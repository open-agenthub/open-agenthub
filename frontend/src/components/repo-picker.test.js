// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import RepoPicker from './RepoPicker.vue'
const mocks = vi.hoisted(() => ({ api: {}, resume: null }))
vi.mock('../api.js', () => ({ api: mocks.api, config: { gitEnabled: true } }))
vi.mock('../lib/reconnect.js', () => ({ watchResume: handler => { mocks.resume = handler; return () => {} } }))
const project = name => ({ fullName: name, url: `https://git.example.com/${name}.git`, defaultBranch: 'main', providerId: 'gl' })
const names = wrapper => wrapper.findAll('.result .full').map(e => e.text())
beforeEach(() => {
  mocks.api.gitProviders = vi.fn().mockResolvedValue([{ id: 'gl', displayName: 'GitLab', connected: true }])
  mocks.api.gitProjects = vi.fn().mockResolvedValue([project('shop/prices')])
})
async function picker(modelValue = []) {
  const wrapper = mount(RepoPicker, { props: { modelValue }, attachTo: document.body })
  await vi.waitFor(() => expect(names(wrapper)).toHaveLength(1))
  return wrapper
}

it('reads the list again on the way back from Connections and keeps what was ticked', async () => {
  const wrapper = await picker()
  await wrapper.get('.result input').setValue(true)
  mocks.api.gitProjects.mockResolvedValue([project('other/account')])
  await mocks.resume()
  await flushPromises()
  expect(names(wrapper)).toEqual(['other/account'])
  expect(wrapper.emitted('update:modelValue').at(-1)[0].map(r => r.url)).toEqual(['https://git.example.com/shop/prices.git'])
  expect(wrapper.get('.chip').text()).toContain('shop/prices')
  wrapper.unmount()
})

it('ignores an answer that comes after a newer one', async () => {
  const wrapper = await picker(), answers = []
  mocks.api.gitProjects.mockImplementation(() => new Promise((resolve, reject) => answers.push({ resolve, reject })))
  await mocks.resume()
  await mocks.resume()
  answers[1].resolve([project('new/one')])
  await flushPromises()
  answers[0].reject(new Error('too late'))
  await flushPromises()
  expect(names(wrapper)).toEqual(['new/one'])
  expect(wrapper.find('.err').exists()).toBe(false)
  wrapper.unmount()
})

it('names the button that removes a repository and keeps the focus in the form', async () => {
  const wrapper = await picker([{ url: 'https://git.example.com/shop/prices.git' }, { url: 'https://git.example.com/shop/checkout.git' }])
  const [first, second] = wrapper.findAll('.chip .x')
  expect([first, second].map(b => b.attributes('aria-label'))).toEqual(['Remove shop/prices', 'Remove shop/checkout'])
  await first.trigger('click')
  await flushPromises()
  expect(document.activeElement.getAttribute('aria-label')).toBe('Remove shop/checkout')
  await wrapper.get('.chip .x').trigger('click')
  await flushPromises()
  expect(document.activeElement).toBe(wrapper.get('.search input').element)
  wrapper.unmount()
})
