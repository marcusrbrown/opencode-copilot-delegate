import { describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, posix, resolve, win32 } from 'node:path'
import {
  confirmOperatorHome,
  hasLocalCopilotSession,
  isCopilotSessionUuid,
  normalizeContinuityError,
  resolveOperatorHome,
  splitMissingPath,
} from '../src/runtime/continuity-checks'

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'continuity-checks-'))
}

const uuid = '123e4567-e89b-12d3-a456-426614174000'

describe('continuity-checks', () => {
  describe('resolveOperatorHome', () => {
    it('should return the default Copilot home when no override is set', () => {
      expect(resolveOperatorHome({})).toBe(resolve(homedir(), '.copilot'))
    })

    it('should honor COPILOT_HOME', () => {
      expect(resolveOperatorHome({ COPILOT_HOME: 'home-copilot' })).toBe(
        resolve('home-copilot'),
      )
    })

    it('should prefer COPILOT_HOME over the legacy COPILOT_CONFIG_DIR', () => {
      expect(
        resolveOperatorHome({
          COPILOT_HOME: 'home-copilot',
          COPILOT_CONFIG_DIR: 'legacy-copilot',
        }),
      ).toBe(resolve('home-copilot'))
    })

    it('should fall back to legacy COPILOT_CONFIG_DIR when COPILOT_HOME is unset', () => {
      expect(
        resolveOperatorHome({ COPILOT_CONFIG_DIR: 'legacy-copilot' }),
      ).toBe(resolve('legacy-copilot'))
    })

    it('should treat an empty COPILOT_HOME as unset', () => {
      expect(
        resolveOperatorHome({
          COPILOT_HOME: '',
          COPILOT_CONFIG_DIR: 'legacy-copilot',
        }),
      ).toBe(resolve('legacy-copilot'))
    })

    it('should treat empty COPILOT_HOME and COPILOT_CONFIG_DIR as unset', () => {
      expect(
        resolveOperatorHome({ COPILOT_HOME: '', COPILOT_CONFIG_DIR: '' }),
      ).toBe(resolve(homedir(), '.copilot'))
    })
  })

  describe('confirmOperatorHome', () => {
    it('should return the canonical operator home when no config_dir is given', async () => {
      const home = makeTempDir()
      try {
        await expect(
          confirmOperatorHome(undefined, { COPILOT_HOME: home }),
        ).resolves.toEqual({ homeDir: realpathSync(home) })
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    it('should return an absolute home for a relative COPILOT_HOME', async () => {
      const result = await confirmOperatorHome(undefined, {
        COPILOT_HOME: 'relative-copilot-home',
      })
      expect(result).toEqual({ homeDir: resolve('relative-copilot-home') })
    })

    it('should resolve a legacy-only COPILOT_CONFIG_DIR to the home', async () => {
      const home = makeTempDir()
      try {
        await expect(
          confirmOperatorHome(undefined, { COPILOT_CONFIG_DIR: home }),
        ).resolves.toEqual({ homeDir: realpathSync(home) })
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    it('should accept a config_dir equal to the operator home', async () => {
      const home = makeTempDir()
      try {
        await expect(
          confirmOperatorHome(home, { COPILOT_HOME: home }),
        ).resolves.toEqual({ homeDir: realpathSync(home) })
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    it('should accept a symlink that resolves to the operator home', async () => {
      const home = makeTempDir()
      const parent = makeTempDir()
      const link = join(parent, 'link')
      symlinkSync(home, link)
      try {
        await expect(
          confirmOperatorHome(link, { COPILOT_HOME: home }),
        ).resolves.toEqual({ homeDir: realpathSync(home) })
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(parent, { recursive: true, force: true })
      }
    })

    it('should reject a different config_dir without echoing any path', async () => {
      const home = makeTempDir()
      const other = makeTempDir()
      try {
        const result = await confirmOperatorHome(other, { COPILOT_HOME: home })
        expect(result).toHaveProperty('error')
        // The supplied path (and the operator home) are never echoed.
        expect(JSON.stringify(result)).not.toContain(other)
        expect(JSON.stringify(result)).not.toContain(home)
        expect(JSON.stringify(result)).not.toContain(basename(other))
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(other, { recursive: true, force: true })
      }
    })

    it('should reject a non-existent config_dir that differs from the home', async () => {
      const home = makeTempDir()
      try {
        const result = await confirmOperatorHome(join(home, 'missing'), {
          COPILOT_HOME: home,
        })
        expect(result).toHaveProperty('error')
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    it('should resolve .. through a symlink the way the kernel does', async () => {
      // root/link -> root/real/sub, so root/link/.. is root/real (not root).
      const root = makeTempDir()
      const home = join(root, 'real')
      mkdirSync(join(home, 'sub'), { recursive: true })
      symlinkSync(join(home, 'sub'), join(root, 'link'))
      try {
        await expect(
          confirmOperatorHome(`${root}/link/..`, { COPILOT_HOME: home }),
        ).resolves.toEqual({ homeDir: realpathSync(home) })
        // A lexical resolve would collapse this to root, which is not the home.
        const lexical = await confirmOperatorHome(root, { COPILOT_HOME: home })
        expect(lexical).toHaveProperty('error')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('should resolve a relative COPILOT_HOME with .. through a symlink the way the kernel does', async () => {
      const root = makeTempDir()
      const home = join(root, 'real')
      mkdirSync(join(home, 'sub'), { recursive: true })
      symlinkSync(join(home, 'sub'), join(root, 'link'))
      const originalCwd = process.cwd()
      process.chdir(root)
      try {
        await expect(
          confirmOperatorHome(undefined, { COPILOT_HOME: 'link/..' }),
        ).resolves.toEqual({ homeDir: realpathSync(home) })
      } finally {
        process.chdir(originalCwd)
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('should resolve a missing home under a symlink + .. through the existing parent', async () => {
      // root/link -> root/real/sub, so root/link/../missing is root/real/missing.
      const root = makeTempDir()
      const real = join(root, 'real')
      mkdirSync(join(real, 'sub'), { recursive: true })
      symlinkSync(join(real, 'sub'), join(root, 'link'))
      try {
        await expect(
          confirmOperatorHome(undefined, {
            COPILOT_HOME: `${root}/link/../missing`,
          }),
        ).resolves.toEqual({ homeDir: join(realpathSync(real), 'missing') })
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('should resolve a relative missing home under a symlink + .. through the existing parent', async () => {
      const root = makeTempDir()
      const real = join(root, 'real')
      mkdirSync(join(real, 'sub'), { recursive: true })
      symlinkSync(join(real, 'sub'), join(root, 'link'))
      const originalCwd = process.cwd()
      process.chdir(root)
      try {
        await expect(
          confirmOperatorHome(undefined, { COPILOT_HOME: 'link/../missing' }),
        ).resolves.toEqual({ homeDir: join(realpathSync(real), 'missing') })
      } finally {
        process.chdir(originalCwd)
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('should not let a symlink + .. lookalike confirm a missing home', async () => {
      // The lexical path root/link/../missing equals the home root/missing, but
      // the kernel resolves it to root/real/missing.
      const root = makeTempDir()
      const real = join(root, 'real')
      mkdirSync(join(real, 'sub'), { recursive: true })
      symlinkSync(join(real, 'sub'), join(root, 'link'))
      try {
        const result = await confirmOperatorHome(`${root}/link/../missing`, {
          COPILOT_HOME: join(realpathSync(root), 'missing'),
        })
        // A mismatch, not a resolution failure, and no path is echoed.
        expect(result).toEqual({
          error: expect.stringContaining(
            "config_dir is not the operator's Copilot home",
          ),
        })
        expect(JSON.stringify(result)).not.toContain(root)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('should confirm an equivalent missing config_dir with two missing components', async () => {
      const root = makeTempDir()
      const real = join(root, 'real')
      mkdirSync(join(real, 'sub'), { recursive: true })
      symlinkSync(join(real, 'sub'), join(root, 'link'))
      const home = join(realpathSync(real), 'missing', 'copilot')
      try {
        await expect(
          confirmOperatorHome(`${root}/link/../missing/copilot`, {
            COPILOT_HOME: home,
          }),
        ).resolves.toEqual({ homeDir: home })
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('should find the deepest existing parent of a deeply missing home', async () => {
      const root = makeTempDir()
      const missing = Array.from({ length: 40 }, (_, i) => `m${i}`)
      try {
        await expect(
          confirmOperatorHome(undefined, {
            COPILOT_HOME: join(root, ...missing),
          }),
        ).resolves.toEqual({ homeDir: join(realpathSync(root), ...missing) })
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it.skipIf(process.platform !== 'win32')(
      'should resolve a junction when the missing leaf is spelled with mixed separators',
      async () => {
        const root = makeTempDir()
        const real = join(root, 'real')
        mkdirSync(real)
        symlinkSync(real, join(root, 'link'), 'junction')
        const home = join(realpathSync(real), 'missing')
        try {
          await expect(
            confirmOperatorHome(`${root}\\link/missing`, {
              COPILOT_HOME: `${root}\\link\\missing`,
            }),
          ).resolves.toEqual({ homeDir: home })
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      },
    )

    it('should return a structured error when .. follows a missing component', async () => {
      const home = makeTempDir()
      try {
        const result = await confirmOperatorHome(undefined, {
          COPILOT_HOME: `${home}/missing/../other`,
        })
        expect(result).toEqual({
          error: 'Could not resolve the Copilot home (ENOENT)',
        })
        expect(JSON.stringify(result)).not.toContain(home)
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    it('should reject an unresolvable config_dir with the same error as a mismatch', async () => {
      const home = makeTempDir()
      const other = makeTempDir()
      const loop = join(home, 'loop')
      symlinkSync(loop, loop)
      try {
        const unresolved = await confirmOperatorHome(loop, {
          COPILOT_HOME: home,
        })
        const mismatch = await confirmOperatorHome(other, {
          COPILOT_HOME: home,
        })
        expect(unresolved).toEqual({
          error: expect.stringContaining(
            "config_dir is not the operator's Copilot home",
          ),
        })
        expect(unresolved).toEqual(mismatch)
        expect(JSON.stringify(unresolved)).not.toContain('ELOOP')
      } finally {
        rmSync(other, { recursive: true, force: true })
        rmSync(home, { recursive: true, force: true })
      }
    })

    it.skipIf(process.platform === 'win32')(
      'should keep a literal backslash in an existing parent directory',
      async () => {
        const root = makeTempDir()
        const parent = join(root, 'a\\b')
        mkdirSync(parent)
        try {
          await expect(
            confirmOperatorHome(undefined, {
              COPILOT_HOME: join(parent, 'missing'),
            }),
          ).resolves.toEqual({
            homeDir: join(realpathSync(parent), 'missing'),
          })
        } finally {
          rmSync(root, { recursive: true, force: true })
        }
      },
    )

    it('should return a distinct error without paths for an unexpected home realpath failure', async () => {
      const parent = makeTempDir()
      const loop = join(parent, 'loop')
      symlinkSync(loop, loop)
      try {
        const result = await confirmOperatorHome(undefined, {
          COPILOT_HOME: loop,
        })
        expect(result).toEqual({
          error: 'Could not resolve the Copilot home (ELOOP)',
        })
      } finally {
        rmSync(parent, { recursive: true, force: true })
      }
    })
  })

  describe('splitMissingPath', () => {
    it('should collapse .. after a missing component on a Windows path', () => {
      expect(splitMissingPath('C:\\base\\absent\\..\\home', win32)).toEqual({
        root: 'C:\\',
        segments: ['base', 'home'],
      })
    })

    it('should split mixed separators on a Windows path', () => {
      expect(splitMissingPath('C:\\base/link\\missing', win32)).toEqual({
        root: 'C:\\',
        segments: ['base', 'link', 'missing'],
      })
    })

    it('should keep the server and share in an extended UNC root', () => {
      expect(
        splitMissingPath('\\\\?\\UNC\\server\\share\\home\\copilot', win32),
      ).toEqual({
        root: '\\\\?\\UNC\\server\\share\\',
        segments: ['home', 'copilot'],
      })
    })

    it('should leave nothing to probe above an incomplete extended UNC root', () => {
      expect(splitMissingPath('\\\\?\\UNC\\server', win32)).toEqual({
        root: '\\\\?\\UNC\\server',
        segments: [],
      })
      expect(splitMissingPath('\\\\?\\UNC\\', win32)).toEqual({
        root: '\\\\?\\UNC\\',
        segments: [],
      })
    })

    it('should pass an extended drive path to the filesystem verbatim', () => {
      expect(splitMissingPath('\\\\?\\C:\\base\\..\\home', win32)).toEqual({
        root: '\\\\?\\C:\\',
        segments: ['base', '..', 'home'],
      })
    })

    it('should keep .. and backslashes raw on a POSIX path', () => {
      expect(splitMissingPath('/base/link/../a\\b/home', posix)).toEqual({
        root: '/',
        segments: ['base', 'link', '..', 'a\\b', 'home'],
      })
    })
  })

  describe('hasLocalCopilotSession', () => {
    it('should return true when the local session database exists', async () => {
      const configDir = makeTempDir()
      const sessionDir = join(configDir, 'session-state', uuid)
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'session.db'), '')

      try {
        await expect(hasLocalCopilotSession(uuid, configDir)).resolves.toBe(
          true,
        )
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return true when only events.jsonl exists (CLI 1.0.116)', async () => {
      const configDir = makeTempDir()
      const sessionDir = join(configDir, 'session-state', uuid)
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'events.jsonl'), '')
      writeFileSync(join(sessionDir, 'workspace.yaml'), '')

      try {
        await expect(hasLocalCopilotSession(uuid, configDir)).resolves.toBe(
          true,
        )
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return true when events.jsonl stat errors but session.db is a regular file', async () => {
      const configDir = makeTempDir()
      const sessionDir = join(configDir, 'session-state', uuid)
      mkdirSync(sessionDir, { recursive: true })
      // Self-referencing symlink: stat raises ELOOP (non-ENOENT) on events.jsonl.
      symlinkSync('events.jsonl', join(sessionDir, 'events.jsonl'))
      writeFileSync(join(sessionDir, 'session.db'), '')

      try {
        await expect(hasLocalCopilotSession(uuid, configDir)).resolves.toBe(
          true,
        )
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return { error } when events.jsonl stat errors and session.db is absent', async () => {
      const configDir = makeTempDir()
      const sessionDir = join(configDir, 'session-state', uuid)
      mkdirSync(sessionDir, { recursive: true })
      symlinkSync('events.jsonl', join(sessionDir, 'events.jsonl'))

      try {
        const result = await hasLocalCopilotSession(uuid, configDir)
        expect(result).toMatchObject({
          error: expect.stringContaining('ELOOP'),
        })
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return false when only workspace.yaml exists (pre-flight failure)', async () => {
      const configDir = makeTempDir()
      const sessionDir = join(configDir, 'session-state', uuid)
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'workspace.yaml'), '')

      try {
        await expect(hasLocalCopilotSession(uuid, configDir)).resolves.toBe(
          false,
        )
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return false when events.jsonl is a directory, not a file', async () => {
      const configDir = makeTempDir()
      const sessionDir = join(configDir, 'session-state', uuid)
      mkdirSync(join(sessionDir, 'events.jsonl'), { recursive: true })

      try {
        await expect(hasLocalCopilotSession(uuid, configDir)).resolves.toBe(
          false,
        )
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return false when the local session database is absent', async () => {
      const configDir = makeTempDir()

      try {
        await expect(hasLocalCopilotSession(uuid, configDir)).resolves.toBe(
          false,
        )
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should return { error } on a non-ENOENT filesystem error (ENOTDIR)', async () => {
      const configDir = makeTempDir()
      // Place a regular file where the uuid directory would be, so stat of
      // `${uuid}/session.db` raises ENOTDIR instead of ENOENT.
      const sessionStateDir = join(configDir, 'session-state')
      mkdirSync(sessionStateDir, { recursive: true })
      writeFileSync(join(sessionStateDir, uuid), '')

      try {
        const result = await hasLocalCopilotSession(uuid, configDir)
        expect(result).toEqual({
          error:
            'Could not check Copilot session marker events.jsonl (ENOTDIR)',
        })
        expect(JSON.stringify(result)).not.toContain(configDir)
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })

    it('should reject traversal-shaped session ids without probing outside session-state', async () => {
      const configDir = makeTempDir()
      const outsidePath = join(configDir, 'outside')
      writeFileSync(outsidePath, '')

      try {
        await expect(
          hasLocalCopilotSession('../outside', configDir),
        ).resolves.toBe(false)
        expect(existsSync(outsidePath)).toBe(true)
      } finally {
        rmSync(configDir, { recursive: true, force: true })
      }
    })
  })

  describe('isCopilotSessionUuid', () => {
    it('should return true for a UUID-shaped Copilot session id', () => {
      expect(isCopilotSessionUuid(uuid)).toBe(true)
    })

    it('should return false for a short hex prefix', () => {
      expect(isCopilotSessionUuid('123e4567')).toBe(false)
    })
  })

  describe('normalizeContinuityError', () => {
    it('should normalize Copilot no-match stderr into a clean message', () => {
      const stderr =
        "Error: No session, task, or name matched 'missing-session'\n"

      expect(normalizeContinuityError(stderr)).toBe(
        "No session, task, or name matched 'missing-session'",
      )
    })

    it('should return null for unrecognized stderr', () => {
      expect(
        normalizeContinuityError('Error: something else failed'),
      ).toBeNull()
    })
  })
})
