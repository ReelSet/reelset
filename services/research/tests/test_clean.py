from research.clean import clean_markdown


def test_links_become_their_text_and_images_vanish():
    out = clean_markdown(
        'See [the paper](https://arxiv.org/abs/1) for details of the proof and its limits.\n'
        '![diagram](https://x.example/a.png)\n'
        '[ ![logo](https://x.example/l.png)](https://x.example/)'
    )
    assert out == 'See the paper for details of the proof and its limits.'


def test_link_only_menu_lines_and_bare_urls_go_but_prose_headings_and_labels_stay():
    out = clean_markdown(
        '  * [About](https://x.example/about)\n'
        '  * [Press Room](https://x.example/press)\n'
        '[Skip to main content](#top)\n'
        'https://x.example/share\n'
        '# Big News\n'
        '**Press Release** | Dec. 2\n'
        'NSA advises owners to move now.\n'
        '- [Read the full advisory for the whole list of steps](https://x.example/a)\n'
    )
    assert out.splitlines() == [
        '# Big News',
        '**Press Release** | Dec. 2',
        'NSA advises owners to move now.',
        '- Read the full advisory for the whole list of steps',
    ]


def test_code_blocks_are_kept_exactly():
    code = 'Run it:\n```python\ndef f(x):\n    if x:\n        return 1\n\n\n    return 2\n```\nDone here.'
    assert clean_markdown(code) == code


def test_short_list_items_stats_and_labels_survive():
    text = (
        'Features\n- Written in Rust\n- 10x faster than pip\n1. Install uv\n'
        '$4.2M raised\n3.2 ms p99 latency\nPython 3.13'
    )
    assert clean_markdown(text) == text


def test_chinese_and_japanese_text_survives():
    text = '这是一个很快的工具。\n速度快。\nこれは速いツールです。'
    assert clean_markdown(text) == text


def test_two_tables_keep_their_separator_rows():
    text = '| a | b |\n|---|---|\n| 1 | 2 |\n\n| c | d |\n|---|---|\n| 3 | 4 |'
    assert clean_markdown(text) == text


def test_only_a_line_repeated_right_after_itself_is_collapsed():
    out = clean_markdown('Search the site\nSearch the site\n\nYes.\n\nNo.\n\nYes.')
    assert out == 'Search the site\n\nYes.\n\nNo.\n\nYes.'


def test_blank_runs_collapse_and_empty_input_is_empty():
    assert clean_markdown('A real sentence one here.\n\n\n\n\nA real sentence two here.') == (
        'A real sentence one here.\n\nA real sentence two here.'
    )
    assert clean_markdown('') == ''
    assert clean_markdown('![x](y)\n\n  * [Home](/)\n') == ''


def test_numbers_and_dates_in_prose_survive_untouched():
    text = 'Revenue grew 73% to $4.2 billion in 2026, up from 3.1 billion.'
    assert clean_markdown(text) == text
