import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import {
  escapePowerShellLikePattern,
  isFrameNewerThan,
  redactLogText,
  resolveSnapshotFilePath,
  terminateChildProcess,
  withTimeout
} from './runtime'

describe('SEC-05 redactLogText', () => {
  it('redacts userinfo from a camera URL', () => {
    expect(redactLogText('rtsp://admin:secret@192.168.0.4:554/live')).toBe(
      'rtsp://***@192.168.0.4:554/live'
    )
  })

  it('redacts multiple credentials on the same stderr line', () => {
    const line =
      'fail rtsp://user1:pass1@10.0.0.1/a then http://user2:pass2@10.0.0.2/b failed'
    const redacted = redactLogText(line)
    expect(redacted).not.toContain('pass1')
    expect(redacted).not.toContain('pass2')
    expect(redacted).toContain('rtsp://***@10.0.0.1/a')
    expect(redacted).toContain('http://***@10.0.0.2/b')
  })

  it('leaves text without credentials untouched', () => {
    expect(redactLogText('Connection refused to 10.0.0.1')).toBe('Connection refused to 10.0.0.1')
    expect(redactLogText('')).toBe('')
  })
})

describe('SEC-10 PowerShell wildcard escaping', () => {
  it('escapes * ? [ ] and backtick before building the -like pattern', () => {
    expect(escapePowerShellLikePattern('cam*?[a]`b')).toBe('cam`*`?`[a`]``b')
    expect(escapePowerShellLikePattern('192.168.0.2')).toBe('192.168.0.2')
  })
})

describe('SEC-08 snapshot path resolution', () => {
  const dir = path.resolve('/tmp/momai-vision/snapshots')

  it('accepts plain ids and resolves inside snapshotsDir', () => {
    const resolved = resolveSnapshotFilePath('1712-abc_DEF.1', dir)
    expect(resolved).toBe(path.join(dir, '1712-abc_DEF.1.jpg'))
    expect(path.dirname(resolved!)).toBe(dir)
  })

  it('rejects traversal and separators', () => {
    expect(resolveSnapshotFilePath('../../etc/passwd', dir)).toBeNull()
    expect(resolveSnapshotFilePath('..\\..\\evil', dir)).toBeNull()
    expect(resolveSnapshotFilePath('a/b', dir)).toBeNull()
    expect(resolveSnapshotFilePath('a\\b', dir)).toBeNull()
    expect(resolveSnapshotFilePath('', dir)).toBeNull()
    expect(resolveSnapshotFilePath('id with space', dir)).toBeNull()
  })
})

describe('RT-07 frame freshness', () => {
  it('accepts any frame when no minTs is given', () => {
    expect(isFrameNewerThan(0, undefined)).toBe(true)
    expect(isFrameNewerThan(undefined, 0)).toBe(true)
  })

  it('rejects frames older than or equal to the tick/step timestamp', () => {
    expect(isFrameNewerThan(999, 1000)).toBe(false)
    expect(isFrameNewerThan(1000, 1000)).toBe(false)
    expect(isFrameNewerThan(undefined, 1000)).toBe(false)
    expect(isFrameNewerThan(1001, 1000)).toBe(true)
  })
})

describe('RT-01/RT-02 escalated child termination', () => {
  class FakeChild extends EventEmitter {
    exitCode: number | null = null
    signalCode: string | null = null
    kills: string[] = []
    kill(signal: string): boolean {
      this.kills.push(signal)
      if (signal === 'SIGTERM') {
        // Simulate a stuck child: ignore SIGTERM so SIGKILL escalation runs.
        return true
      }
      if (signal === 'SIGKILL') {
        this.signalCode = 'SIGKILL'
        queueMicrotask(() => this.emit('exit', null, 'SIGKILL'))
      }
      return true
    }
  }

  it('sends SIGTERM and escalates to SIGKILL, resolving on exit', async () => {
    vi.useFakeTimers()
    try {
      const child = new FakeChild()
      const termination = terminateChildProcess(child as any, 'test')
      expect(child.kills).toEqual(['SIGTERM'])
      await vi.advanceTimersByTimeAsync(1000)
      expect(child.kills).toEqual(['SIGTERM', 'SIGKILL'])
      await termination
      expect(child.signalCode).toBe('SIGKILL')
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves immediately for an already exited child', async () => {
    const child = new FakeChild()
    child.exitCode = 0
    await terminateChildProcess(child as any, 'test')
    expect(child.kills).toEqual([])
  })
})

describe('RT-05 withTimeout abort support', () => {
  it('resolves the wrapped promise before timeout', async () => {
    await expect(withTimeout(Promise.resolve(42), 1000, 'ok')).resolves.toBe(42)
  })

  it('aborts the AbortController when the deadline expires', async () => {
    const ac = new AbortController()
    const pending = new Promise<never>(() => { })
    const wrapped = withTimeout(pending, 25, 'slow op', ac)
    await expect(wrapped).rejects.toThrow(/slow op timed out/)
    expect(ac.signal.aborted).toBe(true)
  })

  it('rejects early when the external controller aborts', async () => {
    const ac = new AbortController()
    const pending = new Promise<never>(() => { })
    const wrapped = withTimeout(pending, 5000, 'slow op', ac)
    ac.abort(new Error('cancelled by caller'))
    await expect(wrapped).rejects.toThrow('cancelled by caller')
  })
})
