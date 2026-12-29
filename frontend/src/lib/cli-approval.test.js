import { describe, expect, it } from 'vitest'
import { withApproval, withDialog } from './cli-approval.js'
import { detectMenu } from './cli-menu.js'
import screens from './cli-approval-screens.json'

// Permission dialogs as Claude Code 2.1.358 drew them (tests/PermissionPromptProof/screens.mjs),
// rendered by xterm 5.5 from the real CLI's output.
const read = (name, relayed) => withApproval(withDialog(detectMenu(screens[name]), screens[name]), relayed)
const call = { tool: 'Bash', description: screens.call.description, detail: screens.call.command }

describe('permission dialogs (#835)', () => {
  it('shows tool, description and the whole command, and who asked', () => {
    {
      const menu = read('agenthub', call)
      expect(menu.title).toBe('Do you want to proceed?')
      expect(menu.options.map(option => option.label)).toEqual(['Yes', 'No'])
      expect(menu.approval).toMatchObject({ tool: 'Bash', description: call.description, detail: call.detail, reason: { source: 'agenthub' } })
      expect(menu).not.toHaveProperty('dialog')
    }
  })

  it('names another hook as a hook, with its reason and without the settings label', () => {
    expect(read('projectHook', call).approval.reason)
      .toEqual({ source: 'hook', text: 'Commands that read the release files need a second look.' })
  })

  it("shows the CLI's own reason", () => {
    expect(read('plain', call).approval).toMatchObject({ detail: call.detail,
      reason: { source: 'cli', text: "A variable in this command can't be checked before it runs" } })
  })

  it('shows the terminal lines, and that some are missing, for a command the CLI scrolled away', () => {
    const { approval } = read('long80', { tool: 'Bash', description: 'Run', detail: screens.longCommand })
    expect(approval).toMatchObject({ hidden: 50, cut: true })
    expect(approval.excerpt).toMatch(/^echo "step 47/)
    expect(approval.detail).toBeUndefined()
    expect(read('agenthub').approval.cut).toBe(false)
  })

  it('shows the terminal lines when no call was relayed', () => {
    const { approval } = read('agenthub')
    expect(approval.tool).toBeUndefined()
    expect(approval.excerpt).toContain('Bash command\nRead CI, release docs')
    expect(approval.excerpt).toContain("sed -n '/release/,$p' | head -80")
    expect(approval.excerpt).not.toContain('Do you want')
    // Said once, as the reason.
    expect(approval.excerpt).not.toMatch(/Hook PreToolUse|settings/)
  })

  // Allowing a command one did not read is worse than seeing the terminal's lines.
  it('never shows a call that is not the one on screen', () => {
    for (const detail of ['rm -rf build', call.detail + '\nrm -rf build', call.detail.slice(1), '']) {
      const { approval } = read('agenthub', { ...call, detail })
      expect(approval.detail, detail).toBeUndefined()
      expect(approval.excerpt).toContain('cd /workspace/repo')
    }
    expect(read('long80', { tool: 'Bash', description: '', detail: screens.longCommand + '; x', sole: true }).approval.detail).toBeUndefined()
    expect(read('agenthub', { ...call, truncated: true }).approval.excerpt).toBeTruthy()
  })

  // Review of #837: the end of a command is no proof, another agent's can end the same way.
  it('does not take a shared end for the same command', () => {
    // Nor when nobody else is known to ask: a subagent's report can be late or lost.
    const other = screens.longCommand.replace(/^.*\n/, 'echo alternate\n')
    for (const relayed of [{ detail: other }, { detail: other, sole: true }, { detail: screens.longCommand, sole: true }]) {
      const { approval } = read('long80', { tool: 'Bash', description: '', ...relayed })
      expect(JSON.stringify(approval)).not.toMatch(/alternate|step 1 of/)
      expect(approval).toMatchObject({ hidden: 50, cut: true })
    }
    // The row that counts the hidden lines gone too: the missing rule above still tells.
    const lines = screens.long80.filter(line => !/more lines/.test(line))
    expect(withApproval(withDialog(detectMenu(lines), lines), { tool: 'Bash', description: '', detail: other, sole: true }).approval).toMatchObject({ cut: true, hidden: 0 })
  })

  // Second review of #837: a line break is part of the command, and a wrapped row looks like one.
  it('does not read a line break on the screen as a wrapped line, nor the reverse', () => {
    const breaks = [...call.detail.matchAll(/\n/g)].map(match => match.index)
    expect(breaks.length).toBe(6)
    for (const name of ['agenthub', 'agenthub80']) for (const at of breaks) for (const instead of ['', ' ']) {
      const detail = call.detail.slice(0, at) + instead + call.detail.slice(at + 1)
      expect(read(name, { ...call, detail }).approval.detail, `${name} ${at}`).toBeUndefined()
    }
    // At 80 columns the CLI wrapped the second line. That proves nothing, so its own rows are shown.
    const { approval } = read('agenthub80', call)
    expect(approval.detail).toBeUndefined()
    expect(approval).toMatchObject({ cut: false, hidden: 0 })
    expect(approval.excerpt).toContain("cat CONTRIBUTING.md | sed -n\n '/release/,$p' | head -80\ncat apps")
    expect(read('agenthub', { ...call, detail: call.detail.replaceAll('\n', '\r\n') }).approval.detail).toBeUndefined()
  })

  it('tells commands apart by the spaces on the screen', () => {
    const detail = 'node -e "console.log(1)"   --flag="a  b"\n\n\techo tab ünïcode 日本語 │ x'
    for (const other of [detail.replace('a  b', 'a b'), detail.replace('a  b', 'a   b'), detail.replace('   --', ' --'), detail.replace('\n\n', '\n')])
      expect(read('odd', { tool: 'Bash', description: '', detail: other, sole: true }).approval.detail, other).toBeUndefined()
    expect(read('agenthub80', { ...call, detail: call.detail.replace('sed -n ', 'sed -n  '), sole: true }).approval.detail).toBeUndefined()
  })

  it('compares through wide characters and bars, and proves nothing by a tab', () => {
    const detail = 'node -e "console.log(1)"   --flag="a  b"\n\n        echo tab ünïcode 日本語 │ x'
    expect(read('odd', { tool: 'Bash', description: '', detail }).approval.detail).toBe(detail)
    expect(read('odd', { tool: 'Bash', description: '', detail: detail.replace('        ', '\t') }).approval.detail).toBeUndefined()
    expect(read('odd', { tool: 'Bash', description: '', detail: detail + '  ' }).approval.detail).toBeUndefined()
  })

  it('shows file and fetch dialogs with their lines', () => {
    const write = read('write', { tool: 'Write', description: '', detail: '/work/notes/release.md' })
    expect(write.title).toBe('Do you want to create release.md?')
    expect(write.approval.excerpt).toMatch(/notes\/release\.md[\s\S]*1 # Release/)
    expect(write.approval.reason.source).toBe('agenthub')
    expect(read('fetch').approval.excerpt).toContain('url: https://example.com/docs')
  })

  it('reads a command drawn between the question and the choices', () => {
    const lines = ['  Would you like to run the following command?', '', '  $ touch first.txt', '', '› 1. Yes, proceed (y)', '  2. No (esc)', '', '  Press enter to confirm or esc to cancel']
    expect(withApproval(withDialog(detectMenu(lines), lines), { tool: 'Bash', description: '', detail: 'touch first.txt' }).approval.detail).toBe('touch first.txt')
    expect(withApproval(withDialog(detectMenu(lines), lines), { tool: 'Bash', description: '', detail: 'first.txt', sole: true }).approval.detail).toBeUndefined()
    expect(withApproval(withDialog(detectMenu(lines), lines)).approval.excerpt.trim()).toBe('$ touch first.txt')
  })

  it('keeps a dialog that is scrolled up to be read', () => {
    const lines = [' │ echo "step 37 of the release check"', ' │ echo "step 38 of t Waiting for your answer (ctrl+end) ↓', '']
    expect(withDialog(detectMenu(lines), lines)).toEqual({ kind: 'scrolled', title: '', options: [], text: 'echo "step 37 of the release check"' })
    const top = ['❯ earlier', '─'.repeat(40), ' Bash command', ' Run', '╌'.repeat(40), ' │ ls', ' │   Waiting for your answer (ctrl+end) ↓']
    expect(withDialog(null, top).text).toBe('Bash command\nRun\nls')
    // Not where the agent merely wrote it.
    expect(withDialog(null, [...lines, '❯ '])).toBe(null)
  })

  it('leaves other menus and questions alone', () => {
    const picker = ['─'.repeat(80), '  Select model', '❯ 1. One', '  2. Two', 'Enter to confirm · Esc to cancel']
    expect(withDialog(detectMenu(picker), picker)).toEqual(detectMenu(picker))
    const question = { ...withDialog(detectMenu(screens.agenthub), screens.agenthub), header: 'Target' }
    expect(withApproval(question, call)).toBe(question)
    expect(withApproval(null, call)).toBe(null)
  })
})
