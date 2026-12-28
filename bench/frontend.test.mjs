// Offline budget controls. Run with node --test bench/frontend.test.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

function measure(t, assets) {
	const root = mkdtempSync(join(tmpdir(), 'summary-budget-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const script = join(root, 'bench/frontend.mjs')
	mkdirSync(join(root, 'bench'))
	copyFileSync(new URL('frontend.mjs', import.meta.url), script)
	const chunks = join(root, '.next/static/chunks')
	mkdirSync(chunks, { recursive: true })
	for (const [name, text] of Object.entries(assets)) writeFileSync(join(chunks, name), text)
	return spawnSync(process.execPath, ['--experimental-vm-modules', script], { encoding: 'utf8' })
}

test('counts generated chunks without executing them or counting source maps', t => {
	const js = 'throw new Error("must never execute")'
	const css = 'body{}'
	const result = measure(t, { 'main.js': js, 'theme.css': css, 'main.js.map': 'ignored' })
	assert.equal(result.status, 0, result.stderr)
	const report = JSON.parse(result.stdout)
	assert.equal(report.files, 2)
	assert.equal(report.scripts, 1)
	assert.equal(report.samples.length, 5)
	assert.equal(report.totals.rawBytes, Buffer.byteLength(js + css))
})

test('an empty bundle cannot pass the frontend budget', t => {
	const result = measure(t, { 'main.mjs': '   ', 'main.css': 'body{}' })
	assert.equal(result.status, 1)
	assert.match(result.stderr, /No JavaScript/)
})

test('compressible assets still count against the raw byte limit', t => {
	const result = measure(t, { 'main.js': 'export {}', 'main.css': ' '.repeat(1_200_000) })
	assert.equal(result.status, 1)
	assert.match(result.stderr, /rawBytes exceeds/)
})
