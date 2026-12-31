import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { validateConfig } from './config'
import { mapStudio } from './mapper'
import { readReports } from './transform'

const FIXTURES = path.join(__dirname, 'fixtures')

test('a teacher Mindbody tags as a trainee comes across by their name alone, and is still found by the tagged one', async () => {
  const config = JSON.parse(readFileSync(path.join(FIXTURES, 'config.json'), 'utf8')) as Record<string, any>
  config.staff.push({ mindbodyName: 'Ivy (Trainee Teacher)', migrate: 'active', email: null, role: 'instructor', teaches: true, noLogin: true, permissions: null })
  const { archive, ids } = mapStudio(await readReports(path.join(FIXTURES, 'reports')), validateConfig(config), '0b8e4a52-6d0f-4c1e-9a57-3f2d1c0b9e8a')
  const ivy = archive.rows.staff_users!.find(s => s.id === ids.staff_users!['Ivy (Trainee Teacher)'])!
  assert.deepEqual([ivy.name, ivy.first_name], ['Ivy', 'Ivy'])
  assert.ok(!archive.rows.staff_users!.some(s => /trainee/i.test(String(s.name))))
})
