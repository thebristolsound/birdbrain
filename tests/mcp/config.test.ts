import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { setSettingsPath } from '@main/services/settings'
import { trimmedOperatorName } from '@main/services/operatorName'
import { readOperatorName, resolveConfig } from '../../src/mcp/config'

describe('MCP server configuration', () => {
  let userData: string

  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), 'birdbrain-mcp-config-'))
    writeFileSync(join(userData, 'birdbrain.db'), '')
    mkdirSync(join(userData, 'captures'))
  })

  afterEach(() => {
    rmSync(userData, { recursive: true, force: true })
  })

  it('takes the data folder from --user-data before the environment', () => {
    const config = resolveConfig(['--user-data', userData], { BIRDBRAIN_USER_DATA: '/elsewhere' })

    expect(config).toEqual({
      userDataPath: userData,
      dbPath: join(userData, 'birdbrain.db'),
      storageRoot: join(userData, 'captures')
    })
  })

  it('falls back to BIRDBRAIN_USER_DATA', () => {
    expect(resolveConfig([], { BIRDBRAIN_USER_DATA: userData }).userDataPath).toBe(userData)
  })

  it('refuses to guess a data folder', () => {
    expect(() => resolveConfig([], {})).toThrow('No Birdbrain data folder given')
  })

  it('refuses a folder with no database', () => {
    rmSync(join(userData, 'birdbrain.db'))

    expect(() => resolveConfig(['--user-data', userData], {})).toThrow('No Birdbrain database')
  })

  it('follows the storage path in settings.json', () => {
    const elsewhere = join(userData, 'evidence')
    mkdirSync(elsewhere)
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ storagePath: elsewhere }))

    expect(resolveConfig(['--user-data', userData], {}).storageRoot).toBe(elsewhere)
  })

  it('stays on the folder in use while another waits for a restart (#2338)', () => {
    const elsewhere = join(userData, 'evidence')
    mkdirSync(elsewhere)
    writeFileSync(
      join(userData, 'settings.json'),
      JSON.stringify({ storagePath: elsewhere, pendingStoragePath: join(userData, 'next') })
    )

    expect(resolveConfig(['--user-data', userData], {}).storageRoot).toBe(elsewhere)
  })

  it('uses the default storage folder when settings.json leaves the path empty', () => {
    writeFileSync(join(userData, 'settings.json'), JSON.stringify({ storagePath: '' }))

    expect(resolveConfig(['--user-data', userData], {}).storageRoot).toBe(
      join(userData, 'captures')
    )
  })

  // The app falls back to its default folder for a settings file it rejects,
  // so the server must read the same folder the app is writing to.
  it('uses the default storage folder when the app would reject settings.json', () => {
    const elsewhere = join(userData, 'evidence')
    mkdirSync(elsewhere)
    const defaults = join(userData, 'captures')
    writeFileSync(
      join(userData, 'settings.json'),
      JSON.stringify({ storagePath: elsewhere, theme: 'neon' })
    )
    expect(resolveConfig(['--user-data', userData], {}).storageRoot).toBe(defaults)

    writeFileSync(join(userData, 'settings.json'), '{"storagePath": "' + elsewhere)
    expect(resolveConfig(['--user-data', userData], {}).storageRoot).toBe(defaults)
  })

  it('refuses a storage folder that does not exist rather than creating it', () => {
    rmSync(join(userData, 'captures'), { recursive: true })

    expect(() => resolveConfig(['--user-data', userData], {})).toThrow('does not exist')
  })

  // Known answers for the name the Exhibit inventory's unnumbered marker depends on (X47,
  // #2270), each checked against the app's own read of the same file.
  describe('the operator name', () => {
    const cases: Array<[string, string | null, string]> = [
      ['no settings file', null, ''],
      ['a saved name', JSON.stringify({ operatorName: 'Saved Operator' }), 'Saved Operator'],
      ['a padded name', JSON.stringify({ operatorName: '  Saved Operator ' }), 'Saved Operator'],
      ['a blank name', JSON.stringify({ operatorName: '   ' }), ''],
      ['no name key', JSON.stringify({ storagePath: '' }), ''],
      [
        'a file the schema rejects',
        JSON.stringify({ operatorName: 'Saved Operator', theme: 'neon' }),
        ''
      ],
      ['a file that does not parse', '{"operatorName": "Saved Operator', ''],
      ['a file holding null', 'null', '']
    ]

    for (const [label, file, expected] of cases) {
      it(`reads ${JSON.stringify(expected)} from ${label}, as the app does, and writes nothing`, () => {
        const settingsPath = join(userData, 'settings.json')
        if (file !== null) writeFileSync(settingsPath, file)
        setSettingsPath(settingsPath)

        expect(readOperatorName(userData)).toBe(expected)
        expect(trimmedOperatorName()).toBe(expected)
        if (file === null) expect(existsSync(settingsPath)).toBe(false)
        else expect(readFileSync(settingsPath, 'utf-8')).toBe(file)
      })
    }

    it('reads the name saved since the last read', () => {
      const settingsPath = join(userData, 'settings.json')
      writeFileSync(settingsPath, JSON.stringify({ operatorName: '' }))
      expect(readOperatorName(userData)).toBe('')

      writeFileSync(settingsPath, JSON.stringify({ operatorName: 'Saved Operator' }))
      expect(readOperatorName(userData)).toBe('Saved Operator')
    })
  })
})
