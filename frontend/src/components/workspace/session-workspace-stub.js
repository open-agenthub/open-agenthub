// SessionWorkspace for tests of what is around it: both slots and the view switch, no files, browser
// or event stream. The view behaves like the real one, so a test can follow which pane is open.
import { defineComponent, h, ref, watch } from 'vue'
export const SessionWorkspaceStub = defineComponent({
  props: { initialView: { type: String, default: 'chat' } }, emits: ['view-change', 'stop'],
  setup(props, { slots, emit, expose }) {
    const view = ref(props.initialView)
    watch(view, value => emit('view-change', value), { immediate: true })
    expose({ view, show: name => { view.value = name }, popOutBrowser() {} })
    return () => h('div', [slots.terminal?.(), slots.default?.()])
  }
})
