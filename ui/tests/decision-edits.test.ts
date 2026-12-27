import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, config, flushPromises, type DOMWrapper } from '@vue/test-utils'
import { setActivePinia, createPinia } from 'pinia'
import ActionDetail from '../src/components/ActionDetail.vue'
import DecisionDialog from '../src/components/DecisionDialog.vue'
import { ApiClient } from '../src/api/client'
import { useAuthStore } from '../src/stores/auth'
import type { Action, DecisionResponse } from '../src/types'
import { collectEdits, fromEditText, toEditText } from '../src/utils/editableValue'

const decided: DecisionResponse = { id: 'act_1', status: 'approved', verdict: 'approve', decided_at: 0, final_preview: { format: 'plain', body: '' } }

function card(payload: Record<string, unknown>, editable: string[]): Action {
  return {
    id: 'act_1',
    kind: 'refund',
    title: 'Refund order 1042',
    preview: { format: 'plain', body: 'Refund 50 EUR' },
    payload,
    editable,
    status: 'pending',
    created_at: 0,
    updated_at: 0,
  }
}

// Vuetify is not loaded: its tags render as plain elements, so clicks and text work.
function open(action: Action, initialVerdict?: 'approve' | 'reject') {
  useAuthStore().apiKey = 'im_signed_in_admin_key'
  return mount(DecisionDialog, { props: { modelValue: false, action, initialVerdict } })
}

const button = (wrapper: { findAll: (selector: string) => DOMWrapper<Element>[] }, label: string) =>
  wrapper.findAll('v-btn').find(b => b.text().includes(label))!

beforeEach(() => {
  config.global.config.warnHandler = () => {}
  setActivePinia(createPinia())
})
afterEach(() => vi.restoreAllMocks())

describe('DecisionDialog edits', () => {
  it('approves a card with an editable number as it is when nothing was edited', async () => {
    const decide = vi.spyOn(ApiClient.prototype, 'decide').mockResolvedValue(decided)
    vi.spyOn(ApiClient.prototype, 'getAction').mockRejectedValue(new Error('not needed'))
    const action = card({ order_id: '1042', amount_cents: 5000, notify: true }, ['payload.amount_cents', 'payload.notify', 'payload.note'])
    const wrapper = open(action, 'approve')
    await wrapper.setProps({ modelValue: true })
    await button(wrapper, 'Confirm approval').trigger('click')
    await flushPromises()
    expect(decide).toHaveBeenCalledWith('act_1', { decision: 'approve', edited: undefined, channel: 'web' })
  })

  it('shows numbers and booleans in their fields and sends an edit back in the same type', async () => {
    const decide = vi.spyOn(ApiClient.prototype, 'decide').mockResolvedValue(decided)
    vi.spyOn(ApiClient.prototype, 'getAction').mockRejectedValue(new Error('not needed'))
    const wrapper = open(card({ amount_cents: 5000, notify: true }, ['payload.amount_cents', 'payload.notify']))
    await wrapper.setProps({ modelValue: true })
    const fields = wrapper.findAll('v-textarea')
    expect(fields.map(f => f.attributes('modelvalue'))).toEqual(['5000', 'true'])
    ;(wrapper.vm as unknown as { editValues: Record<string, string> }).editValues['payload.amount_cents'] = '2500'
    await button(wrapper, 'Approve').trigger('click')
    await button(wrapper, 'Confirm approval').trigger('click')
    await flushPromises()
    expect(decide).toHaveBeenCalledWith('act_1', { decision: 'approve', edited: { 'payload.amount_cents': 2500 }, channel: 'web' })
  })

  it('refuses an edit that does not fit the field, before anything is sent', async () => {
    const decide = vi.spyOn(ApiClient.prototype, 'decide')
    const wrapper = open(card({ amount_cents: 5000 }, ['payload.amount_cents']))
    await wrapper.setProps({ modelValue: true })
    ;(wrapper.vm as unknown as { editValues: Record<string, string> }).editValues['payload.amount_cents'] = '25 EUR'
    await button(wrapper, 'Approve').trigger('click')
    await button(wrapper, 'Confirm approval').trigger('click')
    await flushPromises()
    expect(decide).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('payload.amount_cents must be a number')
  })
})

describe('ActionDetail inline edits', () => {
  function detail(action: Action) {
    return mount(ActionDetail, {
      props: { modelValue: true, action },
      global: { stubs: { DecisionDialog: true, MarkdownPreview: true, PayloadViewer: true } },
    })
  }
  type DetailVm = { editValues: Record<string, string>, initialEditedForDialog?: Record<string, unknown> }

  it('shows an editable number instead of an empty field', () => {
    const wrapper = detail(card({ amount_cents: 5000 }, ['payload.amount_cents']))
    expect(wrapper.find('.field-value').text()).toBe('5000')
  })

  it('hands the edit on as a number, or says why it cannot', async () => {
    const wrapper = detail(card({ amount_cents: 5000 }, ['payload.amount_cents']))
    const vm = wrapper.vm as unknown as DetailVm
    vm.editValues['payload.amount_cents'] = '25 EUR'
    await wrapper.vm.$nextTick()
    await button(wrapper, 'Approve with edits').trigger('click')
    expect(wrapper.text()).toContain('payload.amount_cents must be a number')
    expect(vm.initialEditedForDialog).toBeUndefined()

    vm.editValues['payload.amount_cents'] = '2500'
    await button(wrapper, 'Approve with edits').trigger('click')
    expect(vm.initialEditedForDialog).toEqual({ 'payload.amount_cents': 2500 })
    expect(wrapper.text()).not.toContain('must be a number')
  })
})

describe('editable values', () => {
  it('writes values out as the reviewer should see them', () => {
    expect(toEditText('Hello')).toBe('Hello')
    expect(toEditText(5000)).toBe('5000')
    expect(toEditText(false)).toBe('false')
    expect(toEditText(undefined)).toBe('')
    expect(toEditText(null)).toBe('')
    expect(toEditText({ to: ['a@example.com'] })).toBe('{\n  "to": [\n    "a@example.com"\n  ]\n}')
  })

  it('reads an edit back in the type the agent sent', () => {
    expect(fromEditText('payload.amount_cents', ' 2500 ', 5000)).toBe(2500)
    expect(fromEditText('payload.rate', '0.5', 1)).toBe(0.5)
    expect(fromEditText('payload.notify', 'false', true)).toBe(false)
    expect(fromEditText('payload.note', '42', 'old')).toBe('42')
    expect(fromEditText('payload.note', 'new', undefined)).toBe('new')
    expect(fromEditText('payload.to', '["b@example.com"]', ['a@example.com'])).toEqual(['b@example.com'])
  })

  it('names the field when an edit does not fit its type', () => {
    expect(() => fromEditText('payload.amount_cents', '', 5000)).toThrow('payload.amount_cents must be a number')
    expect(() => fromEditText('payload.amount_cents', 'Infinity', 5000)).toThrow('must be a number')
    expect(() => fromEditText('payload.amount_cents', '0x10', 5000)).toThrow('must be a number')
    expect(() => fromEditText('payload.amount_cents', '1e3', 5000)).toThrow('must be a number')
    expect(fromEditText('payload.amount_cents', '-12.50', 5000)).toBe(-12.5)
    expect(fromEditText('payload.note', '007', null)).toBe('007')
    expect(() => fromEditText('payload.notify', 'yes', true)).toThrow('payload.notify must be true or false')
    expect(() => fromEditText('payload.to', '[oops', ['a'])).toThrow('payload.to must be valid JSON')
  })

  it('sends only the fields whose text changed', () => {
    const action = card({ amount_cents: 5000, note: 'hi', notify: true }, ['payload.amount_cents', 'payload.note', 'payload.notify', 'payload.missing'])
    const shown = { 'payload.amount_cents': '5000', 'payload.note': 'hi there', 'payload.notify': 'true', 'payload.missing': '' }
    expect(collectEdits(action, action.editable, shown)).toEqual({ 'payload.note': 'hi there' })
  })
})
