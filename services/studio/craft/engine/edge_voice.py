"""Voice every scene with edge-tts and time each script word against the audio.

Reads one JSON request on stdin: {voice, rate, outDir, fps, parallel, scenes: [{id, text}]}.
Writes one JSON answer on stdout: {scenes: [{id, mp3, frames, words: [...]}]}. Progress goes to stderr.
Word times are frames (at `fps`) from the start of the scene's own clip.

Ported from studio/runner/template/scripts/build_voice.py: the same token grammar and the same
character-level alignment of the engine's word boundaries onto the script tokens.
"""

import asyncio
import difflib
import json
import random
import re
import sys
from pathlib import Path

import edge_tts

TOKEN_RE = re.compile(r'\*?\{[^}]*\}\S*|\S+')
BRACE_RE = re.compile(r'\{([^|}]*)\|([^}]*)\}')
MIN_ALIGNED = 0.95
# Pauses between the engine's attempts on one scene; "no audio" tends to last a minute or so.
BACKOFF = (3, 8, 20, 45)
ATTEMPTS = len(BACKOFF) + 1
# A scene that still fails after its attempts gets another go on its own, after the others finish.
SECOND_PASS_PAUSE = 15


def jittered(seconds: float) -> float:
    return seconds * random.uniform(0.75, 1.25)


def log(msg: str) -> None:
    print(f'[voice] {msg}', file=sys.stderr, flush=True)


def norm(s: str) -> str:
    return re.sub(r'[^a-z0-9]', '', s.lower())


def parse(text: str) -> list[dict]:
    """Script tokens: `/` starts a caption chunk, `@pose` is skipped, `*word` is boxed, `{shown|said}`."""
    words, chunk = [], 0
    for raw in TOKEN_RE.findall(text):
        if raw == '/':
            chunk += 1
            continue
        if raw.startswith('@'):
            continue
        box = raw.startswith('*')
        body = (raw.strip('*') if box else raw).replace('*', '')
        shown = BRACE_RE.sub(lambda m: m.group(1), body)
        said = BRACE_RE.sub(lambda m: m.group(2), body)
        words.append({'text': shown, 'spoken': said, 'box': box, 'chunk': chunk})
    return words


async def synth_once(text: str, voice: str, rate: str, out: Path) -> list[dict]:
    comm = edge_tts.Communicate(text, voice, rate=rate, boundary='WordBoundary')
    bounds = []
    with out.open('wb') as f:
        async for ev in comm.stream():
            if ev['type'] == 'audio':
                f.write(ev['data'])
            elif ev['type'] == 'WordBoundary':
                bounds.append({'t': ev['offset'] / 1e7, 'd': ev['duration'] / 1e7, 'w': ev['text']})
    return bounds


async def synth(text: str, voice: str, rate: str, out: Path) -> list[dict]:
    for attempt in range(1, ATTEMPTS + 1):
        try:
            return await synth_once(text, voice, rate, out)
        except edge_tts.exceptions.NoAudioReceived:
            log(f'no audio from the engine for {out.name} (attempt {attempt}/{ATTEMPTS})')
            if attempt < ATTEMPTS:
                await asyncio.sleep(jittered(BACKOFF[attempt - 1]))
    raise RuntimeError(f'the engine gave no audio {ATTEMPTS} times for {out.name}')


def align(words: list[dict], bounds: list[dict], fps: int) -> float:
    """Map word boundaries onto script tokens through character positions, so split words
    (sign-ins) and number readings never shift the rest of the scene. Returns the share matched."""
    tok_chars, tok_of = '', []
    for i, w in enumerate(words):
        n = norm(w['spoken'])
        tok_chars += n
        tok_of += [i] * len(n)
    b_chars, b_of = '', []
    for j, b in enumerate(bounds):
        n = norm(b['w'])
        b_chars += n
        b_of += [j] * len(n)
    starts: dict[int, float] = {}
    ends: dict[int, float] = {}
    sm = difflib.SequenceMatcher(None, tok_chars, b_chars, autojunk=False)
    for a, b, size in sm.get_matching_blocks():
        for k in range(size):
            ti, bi = tok_of[a + k], b_of[b + k]
            bd = bounds[bi]
            starts[ti] = min(starts.get(ti, 1e9), bd['t'])
            ends[ti] = max(ends.get(ti, 0), bd['t'] + bd['d'])
    matched = len(starts)
    last = 0.0
    for i, w in enumerate(words):
        if i not in starts:
            starts[i] = last
            ends[i] = last + 0.2
        w['start'] = round(starts[i] * fps)
        w['end'] = round(ends[i] * fps)
        last = ends[i]
    return matched / len(words)


async def main(req: dict) -> dict:
    out_dir = Path(req['outDir'])
    out_dir.mkdir(parents=True, exist_ok=True)
    fps = int(req['fps'])

    async def one(scene: dict, gate: asyncio.Semaphore) -> dict:
        words = parse(scene['text'])
        if not words:
            raise ValueError(f"scene {scene['id']} has no narration words")
        mp3 = out_dir / f"{scene['id']}.mp3"
        spoken = ' '.join(w['spoken'] for w in words)
        for attempt in (1, 2):
            async with gate:
                bounds = await synth(spoken, req['voice'], req['rate'], mp3)
            aligned = align(words, bounds, fps)
            if aligned >= MIN_ALIGNED:
                break
            log(f"{scene['id']}: only {aligned:.0%} of words aligned (attempt {attempt})")
        else:
            raise RuntimeError(f"scene {scene['id']}: only {aligned:.0%} of words aligned")
        for w in words:
            w.pop('spoken', None)
        log(f"{scene['id']}: {len(words)} words, {len(bounds)} boundaries")
        return {'id': scene['id'], 'mp3': mp3.name, 'words': words}

    scenes = req['scenes']
    gate = asyncio.Semaphore(int(req.get('parallel', 2)))
    first = await asyncio.gather(*(one(s, gate) for s in scenes), return_exceptions=True)
    done: dict[str, dict] = {}
    failed: list[dict] = []
    for scene, res in zip(scenes, first):
        if isinstance(res, ValueError):
            raise res
        if isinstance(res, BaseException):
            failed.append(scene)
        else:
            done[scene['id']] = res
    if failed:
        log(f'{len(failed)} of {len(scenes)} scenes failed, retrying them one at a time')
        await asyncio.sleep(jittered(SECOND_PASS_PAUSE))
        one_at_a_time = asyncio.Semaphore(1)
        for scene in failed:
            done[scene['id']] = await one(scene, one_at_a_time)
    return {'scenes': [done[s['id']] for s in scenes]}


if __name__ == '__main__':
    print(json.dumps(asyncio.run(main(json.load(sys.stdin)))))
