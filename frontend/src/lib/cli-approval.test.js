import { describe, expect, it } from 'vitest'
import { withApproval, withDialog } from './cli-approval.js'
import { detectMenu } from './cli-menu.js'
import screens from './cli-approval-screens.json'
import content from './cli-approval-content-screens.json'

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
    // Every row but the CLI's own rules, the hook's as well: said twice is better than left out.
    expect(approval.excerpt).toContain('Hook PreToolUse:Bash requires confirmation for this command:\nOpen AgentHub [settings]')
    expect(approval.reason.source).toBe('agenthub')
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
      expect(read('odd', { tool: 'Bash', description: 'Odd characters', detail: other, sole: true }).approval.detail, other).toBeUndefined()
    expect(read('agenthub80', { ...call, detail: call.detail.replace('sed -n ', 'sed -n  '), sole: true }).approval.detail).toBeUndefined()
  })

  it('compares through wide characters and bars, and proves nothing by a tab', () => {
    const detail = 'node -e "console.log(1)"   --flag="a  b"\n\n        echo tab ünïcode 日本語 │ x'
    expect(read('odd', { tool: 'Bash', description: 'Odd characters', detail }).approval.detail).toBe(detail)
    expect(read('odd', { tool: 'Bash', description: 'Odd characters', detail: detail.replace('        ', '\t') }).approval.detail).toBeUndefined()
    expect(read('odd', { tool: 'Bash', description: 'Odd characters', detail: detail + '  ' }).approval.detail).toBeUndefined()
  })

  it('shows file and fetch dialogs with their lines', () => {
    const write = read('write', { tool: 'Write', description: '', detail: '/work/notes/release.md' })
    expect(write.title).toBe('Do you want to create release.md?')
    expect(write.approval.excerpt).toMatch(/notes\/release\.md[\s\S]*1 # Release/)
    // This dialog draws the hook's text above the content, where a file name or its lines could stand too.
    expect(write.approval.reason).toBe(null)
    expect(write.approval.excerpt).toContain('Hook PreToolUse:Write requires confirmation for this edit:\nOpen AgentHub [settings]')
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
    const top = ['❯ earlier', '─'.repeat(60), ' Bash command', ' Run', '╌'.repeat(60), ' │ ls', ' │   Waiting for your answer (ctrl+end) ↓']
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

// Commands that print the CLI's own words and lines, drawn by Claude Code 2.1.358 and Codex 0.180.0
// (tests/PermissionPromptProof/README.md).
describe('commands that contain what a dialog looks like', () => {
  const show = (rows, relayed, screen) => withApproval(withDialog(detectMenu(rows), rows, screen), relayed)
  const squash = text => text.replace(/[\s│]+/g, '')
  // Each line of the command, in order, however the terminal broke it.
  const missing = (command, excerpt) => {
    let at = 0
    const text = squash(excerpt)
    return command.split('\n').map(squash).filter(line => {
      const found = text.indexOf(line, at)
      if (found >= 0) at = found + line.length
      return found < 0
    })
  }

  it('shows every line of the command', () => {
    for (const [name, call] of [['hookRows', 'hookRows'], ['hookRowsNarrow', 'hookRows'], ['ruleRows', 'ruleRows']]) {
      const { approval, title, options } = show(content[name])
      expect(missing(content.calls[call], approval.excerpt), name).toEqual([])
      expect(approval, name).toMatchObject({ cut: false, hidden: 0 })
      expect(title).toBe('Do you want to proceed?')
      expect(options.map(option => option.label)).toEqual(['Yes', 'No'])
    }
  })

  it('takes the reason from below the dialog\'s own rule only', () => {
    for (const name of ['hookRows', 'hookRowsNarrow', 'ruleRows', 'ruleRowsShort'])
      expect(show(content[name]).approval.reason, name).toEqual({ source: 'agenthub',
        text: 'Open AgentHub could not be reached, so auto-approve and its other approval settings could not answer. Please decide here.' })
    // Without the CLI's own hook rows, the ones in the command are no reason.
    const rows = content.hookRows.filter((_, index, all) => index <= all.findLastIndex(row => /^╌+$/.test(row)) || !/│|settings\.json/.test(all[index]))
    expect(show(rows).approval.reason).toBe(null)
    // Nor is there one while the lower rule cannot be told apart.
    expect(show(content.hookRows.map(row => row.replace(/^╌+$/, '╌'.repeat(100)))).approval.reason).toBe(null)
  })

  it('does not repeat our name for another hook', () => {
    const said = text => show(screens.projectHook.map(row => row.replace('Commands that read the release files need a second look.', text))).approval.reason
    expect(said('Open AgentHub: nothing to do')).toEqual({ source: 'hook', text: '' })
    expect(said('open agenthub agrees')).toEqual({ source: 'hook', text: '' })
    expect(said('Please look twice')).toEqual({ source: 'hook', text: 'Please look twice' })
    expect(said("Open AgentHub asks you to confirm this. It would send the signed-in account's email address.").source).toBe('agenthub')
  })

  it('says that something is missing at every height that does not show all of it', () => {
    for (const name of ['hookRows', 'hookRowsNarrow', 'ruleRows']) {
      const all = content[name], cols = Math.max(...all.map(row => row.length))
      const choices = all.findLastIndex(row => /1\. Yes/.test(row))
      for (let top = 1; top < choices; top += 1) {
        const { approval } = show(all.slice(top), undefined, { cols }) || {}
        if (!approval) continue
        expect(approval.cut, `${name} from row ${top}`).toBe(true)
      }
    }
    expect(show(content.ruleRowsShort).approval).toMatchObject({ cut: true, hidden: 7 })
  })

  it('takes no rule from a row the terminal wrapped, nor a shorter or indented one', () => {
    const at = content.ruleRows.findIndex(row => /^ │ ─+$/.test(row))
    const own = content.ruleRows.with(at, '─'.repeat(120))
    const wrapped = own.map((_, index) => index === at)
    expect(missing(content.calls.ruleRows, show(own, undefined, { cols: 120, wrapped }).approval.excerpt)).toEqual([])
    // A window that is wider than the session: no rule is certain, so everything on the screen is shown.
    const { approval } = show(content.ruleRows, undefined, { cols: 140 })
    expect(approval).toMatchObject({ cut: true, reason: null })
    expect(missing(content.calls.ruleRows, approval.excerpt)).toEqual([])
    const scrolled = [...content.ruleRows.slice(0, 20), ' │   Waiting for your answer (ctrl+end) ↓']
    expect(withDialog(detectMenu(scrolled), scrolled).text).toContain('word word')
  })

  it('says that there may be more where the terminal wrapped any row', () => {
    const call = { tool: 'Bash', description: 'Print words', detail: '│ ls -la' }
    const wrapped = content.bar.map((_, index) => index === content.bar.length - 1)
    const { approval } = show(content.bar, call, { cols: 120, wrapped })
    expect(approval).toMatchObject({ cut: true, excerpt: expect.stringContaining('│ ls -la') })
    expect(show(content.bar, call, { cols: 120, wrapped: wrapped.map(() => false) }).approval.detail).toBe('│ ls -la')
    expect(show(content.codexChoices, undefined, { cols: 100, wrapped: content.codexChoices.map((_, index) => index === 0) }).approval.cut).toBe(true)
  })

  it('shows what the dialog says above the command, unless the call says it too', () => {
    const rows = screens.agenthub.map(row => row.replace(/^ Bash command$/, ' Bash command (unsandboxed)'))
    const { approval } = show(rows, { ...call, complete: true })
    expect(approval.detail).toBeUndefined()
    expect(approval.excerpt).toMatch(/^Bash command \(unsandboxed\)\n/)
    expect(read('agenthub', { ...call, description: 'Something else' }).approval.detail).toBeUndefined()
    expect(read('agenthub', { ...call, tool: 'Other' }).approval.detail).toBeUndefined()
  })

  it("keeps Codex's environment and reason on the card", () => {
    const rows = ['  Would you like to run the following command?', '', '  Environment: local', '', '  Reason: Print words', '', '  $ ls', '', '› 1. Yes, proceed (y)', '  2. No (esc)']
    expect(show(rows, { tool: 'Bash', description: '', detail: 'ls', complete: true }).approval).toMatchObject({ cut: false, excerpt: expect.stringMatching(/Environment: local[\s\S]*Reason: Print words[\s\S]*\$ ls$/) })
  })

  it('keeps a bar that belongs to the command', () => {
    const call = { tool: 'Bash', description: 'Print words', detail: '│ ls -la' }
    expect(show(content.bar, call).approval.detail).toBe('│ ls -la')
    expect(show(content.bar, { ...call, detail: 'ls -la' }).approval).toMatchObject({ excerpt: expect.stringContaining('\n│ ls -la\n') })
  })

  it('does not prove a line break where the CLI may have broken the line', () => {
    const rows = detail => ['─'.repeat(40), ' Bash command', ' Run', '╌'.repeat(40), ...detail.split('\n').map(line => ` │ ${line}`), '╌'.repeat(40), '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' esc to cancel']
    const long = 'echo ' + 'x'.repeat(28) + '\n && y'
    expect(show(rows(long), { tool: 'Bash', description: 'Run', detail: long }).approval.detail).toBeUndefined()
    const short = 'echo x\necho y'
    expect(show(rows(short), { tool: 'Bash', description: 'Run', detail: short }).approval.detail).toBe(short)
  })

  it('starts a Codex dialog at its first question, whatever the command repeats', () => {
    const question = 'Would you like to run the following command?'
    for (const name of ['codexQuestion', 'codexChoices']) {
      const { title, approval } = show(content[name])
      expect(title).toBe(question)
      expect(approval.excerpt.match(/word/g).length, name).toBe(41)
      expect(approval.reason).toBe(null)
    }
    // A question twice: which one is the dialog's is not certain, so the card says to read it in the terminal.
    expect(show(content.codexQuestion).approval.cut).toBe(true)
    expect(show(content.codexChoices).approval).toMatchObject({ cut: true, excerpt: expect.stringMatching(/echo middle[\s\S]*echo last\?$/) })
    // Codex cuts at the end, not at the start.
    expect(show(content.codexLong).approval).toMatchObject({ cut: true, below: true, excerpt: expect.stringContaining('echo "line 0"') })
    // Its own question not on the screen or not recognised: the one in the command starts nothing.
    const rows = content.codexQuestion.slice(content.codexQuestion.findIndex(row => row.includes(question)) + 1)
    expect(show(rows).approval).toMatchObject({ cut: true, excerpt: expect.stringContaining('$ printf') })
  })

  it('passes on every value of the call, and whether that is all', () => {
    const more = [{ name: 'timeout', value: '5' }]
    expect(read('agenthub', { ...call, more, complete: true }).approval).toMatchObject({ detail: call.detail, more, complete: true })
    expect(read('agenthub', call).approval).not.toHaveProperty('complete')
  })
})
