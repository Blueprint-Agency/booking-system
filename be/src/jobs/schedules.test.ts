import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import cron from 'node-cron'
import { jobCrons, scheduledJobs, startingApart } from './index'

describe('when the jobs start', () => {
  test('every job has a schedule the scheduler takes', () => {
    assert.deepEqual(
      jobCrons.map(job => job.name).sort(),
      Object.keys(scheduledJobs).sort(),
    )
    for (const job of jobCrons) assert.equal(cron.validate(job.cron), true, `${job.name}: ${job.cron}`)
  })

  test('a schedule stays valid however many jobs come before it', () => {
    for (let position = 0; position < 100; position++) {
      const schedule = startingApart('*/5 * * * *', position)
      assert.equal(cron.validate(schedule), true, schedule)
    }
  })
})
