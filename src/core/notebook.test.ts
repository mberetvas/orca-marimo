import { assert, test } from 'orca/testing'
import { inlineDependencies, isMarimoNotebook, outsideIndexEntries, parseNotebookMeta, textHash } from './notebook'
import { NB } from './test-fixtures'

test('detects a real notebook only', () => {
  assert.equal(isMarimoNotebook(NB), true)
  assert.equal(isMarimoNotebook('import marimo as mo\nprint(mo)\n'), false) // library use, no App
  assert.equal(isMarimoNotebook('s = "import marimo\\napp = marimo.App("\n'), false) // string mention
  assert.equal(isMarimoNotebook('# import marimo\n# app = marimo.App()\n'), false) // comments
})

test('reads meta', () => {
  assert.deepEqual(parseNotebookMeta(NB), { generatedWith: '0.25.2', hasInlineDeps: false })
  assert.equal(parseNotebookMeta('# /// script\n# dependencies = ["polars"]\n# ///\n' + NB).hasInlineDeps, true)
  assert.deepEqual(parseNotebookMeta('import marimo\napp = marimo.App()\n'), {
    generatedWith: null,
    hasInlineDeps: false
  })
})

test('textHash is the SHA-256 hex of the UTF-8 text', () => {
  assert.equal(textHash(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(textHash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

const script = (...lines: string[]) => `# /// script\n${lines.map((l) => `# ${l}`.trimEnd()).join('\n')}\n# ///\n${NB}`

test('inlineDependencies reads a one-line array', () => {
  assert.deepEqual(inlineDependencies(script('dependencies = ["polars", "pandas"]')), ['polars', 'pandas'])
})

test('inlineDependencies reads a multi-line array, with requires-python and a trailing comma', () => {
  const text = script(
    'requires-python = ">=3.11"',
    'dependencies = [',
    '    "marimo>=0.20",',
    '    "numpy",',
    ']'
  )
  assert.deepEqual(inlineDependencies(text), ['marimo', 'numpy'])
})

test('inlineDependencies keeps only the name: extras, specifiers, markers and URLs are stripped', () => {
  const text = script(
    'dependencies = [',
    '    "dlt[postgres,duckdb]>=1.0",',
    "    'scikit-learn==1.5.*',",
    '    "Opencv_Python ; python_version >= \'3.9\'",',
    '    "zope.interface~=6.0",',
    '    "pkg @ https://example.com/pkg.whl",',
    ']'
  )
  assert.deepEqual(inlineDependencies(text), ['dlt', 'scikit-learn', 'Opencv_Python', 'zope.interface', 'pkg'])
})

test('inlineDependencies ignores comments, also after an entry and with a bracket in them', () => {
  const text = script(
    'dependencies = [',
    '    # "commented-out",',
    '    "polars",  # fast ] dataframes',
    '    "duckdb", # "not-this"',
    ']'
  )
  assert.deepEqual(inlineDependencies(text), ['polars', 'duckdb'])
})

test('inlineDependencies ignores other keys that end in dependencies', () => {
  const text = script(
    'dependencies = ["a"]',
    '[tool.uv]',
    'dev-dependencies = ["pytest"]',
    '[project.optional-dependencies]',
    'optional-dependencies = ["b"]'
  )
  assert.deepEqual(inlineDependencies(text), ['a'])
})

test('inlineDependencies is empty without a block, with an empty array, or when the block is not closed', () => {
  assert.deepEqual(inlineDependencies(NB), [])
  assert.deepEqual(inlineDependencies(script('dependencies = []')), [])
  assert.deepEqual(inlineDependencies(script('requires-python = ">=3.11"')), [])
  assert.deepEqual(inlineDependencies('# /// script\n# dependencies = ["x"]\n' + NB), [])
})

test('inlineDependencies reads only the script block and handles CRLF', () => {
  const crlf = '# /// script\r\n# dependencies = [\r\n#   "polars",\r\n# ]\r\n# ///\r\n' + NB
  assert.deepEqual(inlineDependencies(crlf), ['polars'])
  const other = `# /// other\n# dependencies = ["no"]\n# ///\n${NB}\n# dependencies = ["no2"]\n`
  assert.deepEqual(inlineDependencies(other), [])
})

const header = (...body: string[]) => `# /// script\n${body.map((l) => `# ${l}`).join('\n')}\n# ///\n`

test('outsideIndexEntries: registry requirements, extras, markers and harmless settings need no review', () => {
  const text = header(
    'requires-python = ">=3.12"',
    'dependencies = [',
    '    "marimo",',
    '    "pandas[excel, parquet] >=2.0, <3",  # a comment with https://x',
    `    "numpy==2.*; python_version < '3.13'",`,
    `    'torch (>=2) ; sys_platform == "linux"',`,
    ']',
    '',
    '[tool.uv]',
    'exclude-newer = "2025-01-01T00:00:00Z"',
    '',
    '[tool.marimo.opengraph]',
    'title = "t"'
  )
  assert.deepEqual(outsideIndexEntries(text), [])
  assert.deepEqual(outsideIndexEntries('import marimo\n'), [])
})

test('outsideIndexEntries: direct references, URLs, VCS and paths are listed', () => {
  const specs = [
    'x @ https://a.example/x.tar.gz',
    'y@file:///tmp/y',
    'https://a.example/z.whl',
    'git+https://a.example/repo',
    './local',
    '/abs/pkg',
    'pkg.tar.gz'
  ]
  const text = header(`dependencies = ["numpy", ${specs.map((s) => `"${s}"`).join(', ')}]`)
  assert.deepEqual(outsideIndexEntries(text), specs)
})

test('outsideIndexEntries: uv settings that change where packages come from are listed', () => {
  for (const key of ['index-url', 'extra-index-url', 'find-links', 'index-strategy']) {
    assert.deepEqual(outsideIndexEntries(header('[tool.uv]', `${key} = "x"`)), [`[tool.uv] ${key} = "x"`])
  }
  assert.deepEqual(outsideIndexEntries(header('[tool.uv.sources]', 'numpy = { git = "https://a.example/n" }')), [
    '[tool.uv.sources] numpy = { git = "https://a.example/n" }'
  ])
  assert.deepEqual(outsideIndexEntries(header('[[tool.uv.index]]', 'url = "https://a.example"')), [
    '[tool.uv.index] url = "https://a.example"'
  ])
  assert.equal(outsideIndexEntries(header('tool.uv.index-url = "x"')).length, 1)
})

test('outsideIndexEntries: what it cannot classify needs review', () => {
  for (const body of [
    'dependencies = ["x \\u0040 https://a.example"]',
    'dependencies = ["""numpy"""]',
    'dependencies = ["numpy"',
    'dependencies = "numpy"',
    '"dependencies" = ["numpy"]',
    '[tool."uv"]',
    'nonsense'
  ]) {
    assert.ok(outsideIndexEntries(header(body)).length > 0, body)
  }
})

test('outsideIndexEntries: reads up to the last closing line, every block, and any line ending', () => {
  const after = '# /// script\n# dependencies = []\n# ///\n# [tool.uv]\n# index-url = "x"\n# ///\n'
  assert.ok(outsideIndexEntries(after).length > 0)
  assert.deepEqual(outsideIndexEntries(header('dependencies = []') + '\n' + header('dependencies = ["a @ b"]')), ['a @ b'])
  assert.deepEqual(outsideIndexEntries(header('dependencies = ["a @ b"]').replaceAll('\n', '\r\n')), ['a @ b'])
})

test('outsideIndexEntries: a hostile run of spaces is read at once, not in minutes', () => {
  const pad = ' '.repeat(2000)
  const started = performance.now()
  assert.ok(outsideIndexEntries(header(`dependencies = ["a${pad}?"]`)).length > 0)
  assert.ok(outsideIndexEntries(header(`dependencies = ["a"${' '.repeat(40_000)}x]`)).length > 0)
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`)
  assert.deepEqual(outsideIndexEntries(header(`dependencies = ["numpy${pad}>=${pad}1.0", ${pad} "polars"]`)), [])
})
