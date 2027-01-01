// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import WorkspaceActivity from './WorkspaceActivity.vue'

describe('the row above the composer', () => {
  it('says that an open approval still waits for the hub', () => {
    const waiting = { state: 'waiting', reason: 'approval', canRespond: true }
    expect(mount(WorkspaceActivity, { props: waiting }).text()).toBe('Waiting for your approval…')
    expect(mount(WorkspaceActivity, { props: { ...waiting, hubAway: true } }).text())
      .toBe('Waiting for your approval… AgentHub could not be reached. Still trying.')
  })
})
