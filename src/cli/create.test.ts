import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createProject } from './create.ts'

test('create scaffolds a project and refuses a non-empty directory', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'ob-create-')), 'My App')
  createProject(dir)
  expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name).toBe('my-app')
  expect(existsSync(join(dir, 'schema/posts.ts'))).toBe(true)
  expect(() => createProject(dir)).toThrow('not empty')
  expect(() => createProject(undefined)).toThrow('Usage')
})
