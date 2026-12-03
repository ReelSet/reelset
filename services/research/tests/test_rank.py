from research.models import DossierChunk, Finding
from research.rank import PRIORITY, rank_findings


def f(label: str, text: str, url: str = 'https://a.example/x', title: str = 'A') -> Finding:
    return Finding(
        label=label, text=text, source_url=url, source_title=title, excerpt=f'verbatim: {text}'
    )


def test_rank_priority_and_cap():
    assert PRIORITY == (
        'counterpoint', 'opinion', 'number', 'fact', 'how-it-works', 'quote', 'context', 'visual',
    )
    findings = [
        f('visual', 'A diagram of the pipeline.', 'https://v.example'),
        f('fact', 'It is written in Zig.', 'https://f.example'),
        f('context', 'It came out of a 2021 side project.', 'https://c.example'),
        f('counterpoint', 'Critics say the benchmarks are cherry-picked.', 'https://k.example'),
        f('quote', '"We rewrote it twice," the maintainer said.', 'https://q.example'),
        f('number', 'Builds went from 9 minutes to 2.', 'https://n.example'),
        f('opinion', 'Commenters like the bundler most.', 'https://o.example'),
        f('how-it-works', 'It uses JavaScriptCore instead of V8.', 'https://h.example'),
        f('fact', '  it is WRITTEN in   zig. ', 'https://other.example'),
    ]

    chunks = rank_findings(findings, target_chars=10_000)

    assert [c.label for c in chunks] == list(PRIORITY)
    assert chunks[0] == DossierChunk(
        label='counterpoint',
        text='Critics say the benchmarks are cherry-picked.',
        source_url='https://k.example',
        source_title='A',
        excerpt='verbatim: Critics say the benchmarks are cherry-picked.',
    )
    assert sum(1 for c in chunks if c.text.casefold().strip().startswith('it is written')) == 1

    capped = rank_findings(findings, target_chars=90)
    assert sum(len(c.text) for c in capped) <= 90
    assert [c.label for c in capped] == ['counterpoint', 'opinion']

    long_first = [f('counterpoint', 'x ' * 60), f('fact', 'Short fact.', 'https://s.example')]
    assert [c.text for c in rank_findings(long_first, target_chars=50)] == ['Short fact.']
    assert rank_findings(findings, target_chars=0) == []
    assert rank_findings([], target_chars=5000) == []


def test_rank_per_source_cap_is_hard_once_eight_chunks_exist():
    from research.rank import MIN_CHUNKS, PER_SOURCE

    assert PER_SOURCE == 4 and MIN_CHUNKS == 8
    a = 'https://a.example/post'
    findings = [f('counterpoint', f'Critic {i} disagrees with the claim.', a) for i in range(9)]
    findings += [f('fact', f'Fact {i} about it.', f'https://s{i}.example') for i in range(4)]

    chunks = rank_findings(findings, target_chars=10_000)
    assert [c.source_url for c in chunks] == [a] * 4 + [f'https://s{i}.example' for i in range(4)]
    assert [c.text for c in chunks[:4]] == [
        f'Critic {i} disagrees with the claim.' for i in range(4)
    ]


def test_rank_overflow_fills_back_only_up_to_eight():
    a = 'https://a.example/post'
    findings = [f('counterpoint', f'Critic {i} disagrees with the claim.', a) for i in range(10)]
    findings.append(f('fact', 'The project is MIT licensed.', 'https://b.example', 'B'))
    findings.append(f('context', 'It follows an older tool.', 'https://c.example', 'C'))

    chunks = rank_findings(findings, target_chars=10_000)
    assert [(c.source_url, c.label) for c in chunks] == [
        (a, 'counterpoint'),
        (a, 'counterpoint'),
        (a, 'counterpoint'),
        (a, 'counterpoint'),
        ('https://b.example', 'fact'),
        ('https://c.example', 'context'),
        (a, 'counterpoint'),
        (a, 'counterpoint'),
    ]
    assert [c.text for c in chunks[6:]] == [
        f'Critic {i} disagrees with the claim.' for i in (4, 5)
    ]

    first_six = sum(len(c.text) for c in chunks[:6])
    tight = rank_findings(findings, target_chars=first_six)
    assert [c.source_url for c in tight] == [a, a, a, a, 'https://b.example', 'https://c.example']


def test_rank_total_cap_is_twenty_chunks():
    from research.rank import MAX_CHUNKS

    assert MAX_CHUNKS == 20
    findings = [f('fact', f'Fact number {i} about it.', f'https://s{i}.example') for i in range(30)]
    chunks = rank_findings(findings, target_chars=30_000)
    assert len(chunks) == 20
    assert [c.source_url for c in chunks] == [f'https://s{i}.example' for i in range(20)]


def test_chunk_carries_the_findings_verbatim_excerpt():
    finding = Finding(
        label='number',
        text='Builds got about four times faster.',
        source_url='https://n.example',
        source_title='N',
        excerpt='builds went from 9 minutes down to 2 minutes',
    )
    [chunk] = rank_findings([finding], target_chars=1000)
    assert chunk.excerpt == 'builds went from 9 minutes down to 2 minutes'
    assert chunk.text == 'Builds got about four times faster.'
    assert chunk.model_dump(by_alias=True)['excerpt'] == finding.excerpt
