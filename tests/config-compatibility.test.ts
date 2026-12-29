import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const supportsVolatile of [false, true]) {
  test(`packaged plugin imports with volatile schemas ${supportsVolatile ? 'available' : 'unavailable'}`, t => {
    const directory = mkdtempSync(join(tmpdir(), 'qoder-config-test-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const outputPath = join(directory, 'stdout')
    // File-backed stdout also works where the Windows sandbox denies subprocess pipes.
    const stdout = openSync(outputPath, 'w')
    // Isolate the legacy capability simulation from all other schema consumers.
    const script = `
      import assert from 'node:assert/strict'
      import z from '@deepseek-ai/schemastery'
      // Initialize the supported host dependency before simulating a missing provider capability.
      await import('@deepseek-ai/dsh-web')
      if (!${supportsVolatile}) delete z.prototype.volatile
      const plugin = await import('./lib/index.js')
      const input = plugin.Config({ region: 'china' })
      assert.equal(typeof input.get === 'function', ${supportsVolatile})
      const value = typeof input.get === 'function' ? input.get() : input
      assert.equal(value.region, 'china')
      assert.equal(value.webSearchMode, 'auto')
      assert.equal(value.imageSearchEnabled, true)
      const overridden = plugin.Config({ webSearchMode: 'always', imageSearchEnabled: false })
      const overriddenValue = typeof overridden.get === 'function' ? overridden.get() : overridden
      assert.equal(overriddenValue.webSearchMode, 'always')
      assert.equal(overriddenValue.imageSearchEnabled, false)
      for (const removedTransport of ['legacy', 'http']) {
        const legacyConfig = plugin.Config({ region: 'global', modelTransport: removedTransport })
        const legacyValue = typeof legacyConfig.get === 'function' ? legacyConfig.get() : legacyConfig
        assert.equal(legacyValue.region, 'global')
      }
      console.log('loaded')
    `
    try {
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('..', import.meta.url), stdio: ['inherit', stdout, 'inherit'],
      })
    } finally {
      closeSync(stdout)
    }
    assert.equal(readFileSync(outputPath, 'utf8').trim(), 'loaded')
  })
}
