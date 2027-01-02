<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { orderedSessions } from './lib/session-order.js'
import { api, auth } from './api.js'
import ActionDialog from './components/ActionDialog.vue'
import ProjectSidebar from './components/ProjectSidebar.vue'
import StartFilesWaiting from './components/StartFilesWaiting.vue'
import { startUploads } from './lib/start-uploads.js'
import TerminalView from './components/TerminalView.vue'
import HomeView from './components/HomeView.vue'
import SessionsView from './components/SessionsView.vue'
import AccountMenu from './components/AccountMenu.vue'
import AppVersion from './components/AppVersion.vue'
import BrandMark from './components/BrandMark.vue'
import NavIcon from './components/NavIcon.vue'
import SkillsPage from './components/skills/SkillsPage.vue'
import UsageView from './components/UsageView.vue'
import NewSessionDialog from './components/NewSessionDialog.vue'
import EditSessionDialog from './components/EditSessionDialog.vue'
import DuplicateSessionDialog from './components/DuplicateSessionDialog.vue'
import ShareSessionDialog from './components/ShareSessionDialog.vue'
import SettingsView from './components/SettingsView.vue'
import AdminView from './components/AdminView.vue'
import SharedSessionView from './components/SharedSessionView.vue'
import SessionSearch from './components/SessionSearch.vue'
import ApiKeyLogin from './components/ApiKeyLogin.vue'
import OnboardingGuide from './components/OnboardingGuide.vue'
import GuideReturnBar from './components/GuideReturnBar.vue'
import { loadGuideState, markDone, nextStep, saveGuideState, shouldAutoOpen } from './lib/onboarding.js'
import { sessionCapabilities } from './lib/access.js'
import ProgressWarning from './components/ProgressWarning.vue'
import { provideProgressWarnings } from './lib/progress-warning.js'
import ToastHost from './components/ToastHost.vue'
import { clearToast, notify } from './lib/toasts.js'
import { readableError } from './lib/errors.js'
import { recoverStarts } from './lib/session-start.js'
import { skillsPath } from './lib/skills.js'
import { inOrder, limited, loadProblem, pollDelay } from './lib/poll.js'
import { watchResume } from './lib/reconnect.js'
import { SETTINGS_DEFAULT_TAB, pageFromPath, pagePath, settingsPath, settingsTabFromPath, sharedTokenFromPath } from './lib/routes.js'
import { detectAlerts, showAlert } from './lib/desktop-notify.js'
import { WAITING_FOR_FILES } from './lib/status.js'
import { answerCount } from './lib/inbox.js'
import { forgetGoneSessions } from './lib/session-drafts.js'
import { SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, clampSidebarWidth, loadSidebarLayout, saveSidebarLayout } from './lib/sidebar-layout.js'

const listedSessions = ref([])
const { transfers, deliver } = startUploads(listedSessions, api, auth, refresh)
// Keep local upload progress out of the list that triggers transfers.
const sessions = computed(() => listedSessions.value.map(session =>
  session.waitingForFiles && transfers.get(session.id)?.busy ? { ...session, uploadingStartFiles: true } : session))
const { dialog: progressDialog, withheld, saveBefore } = provideProgressWarnings()
const projects = ref([])
const activeId = ref(null)
const initialUi = ref(null)
const page = ref(null)
const editId = ref(null)
// The setting a link in the session page leads to, opened and focused in Edit session.
const editField = ref('')
const sessionsLoaded = ref(false)
const isAdmin = ref(false)
// Set to the signed-in username while no admin is designated (docs/admin-bootstrap.md).
const noAdminUser = ref('')
// Admins only, under OIDC: names from API-key mode that still own data (docs/admin-bootstrap.md).
const singleUserOwnerData = ref([])
const settingsTab = ref(SETTINGS_DEFAULT_TAB)
const query = ref('')
const mobileNavigationOpen = ref(false)
const NAV = [
  { key: 'inbox', label: 'Inbox' }, { key: 'sessions', label: 'All sessions' },
  { key: 'routines', label: 'Routines' }, { key: 'skills', label: 'Skills' }, { key: 'usage', label: 'Usage & cost' },
  // Last, because it is read once; a first visit opens it by itself (#857).
  { key: 'guide', label: 'Getting started' }
]
const navOn = key => key === 'inbox' ? !page.value && !activeId.value : page.value === key
// The phone's drawer is a dialog over the page: it takes the focus, the page behind it is inert, and
// closing gives the focus back to whatever opened it. "Phone" follows the width, so a drawer left
// open while the window grows cannot leave the desktop page inert.
const phone = ref(false)
let phoneQuery
const followPhone = () => { phone.value = phoneQuery.matches; if (!phone.value) mobileNavigationOpen.value = false }
const drawerOpen = computed(() => phone.value && mobileNavigationOpen.value)
const drawerClose = ref(null)
let drawerOpener = null
function openNavigation() {
  drawerOpener = document.activeElement
  mobileNavigationOpen.value = true
}
watch(drawerOpen, async open => {
  await nextTick()
  if (open && !searchOpen.value) drawerClose.value?.focus()
})
// Choosing something in the drawer opens a page that may set the focus itself; only a focus that
// was lost with the drawer goes to the button that opens it again.
watch(mobileNavigationOpen, async open => {
  if (open) return
  await nextTick()
  if (phone.value && document.activeElement === document.body) document.querySelector('[data-navigation-toggle]')?.focus()
}, { flush: 'post' })
function navigate(key) { sessionsFilter.value = 'All'; if (key === 'inbox') goHome(); else if (key === 'guide') openGuide(); else if (key === 'skills') openSkills(); else openPage(key); mobileNavigationOpen.value = false }
const searchBox = ref(null)
const sharedToken = sharedTokenFromPath(location.pathname)
const activeSession = computed(() => sessions.value.find(session => session.id === activeId.value) || null)
const editSession = computed(() => sessions.value.find(session => session.id === editId.value) || null)
const needsLogin = !sharedToken && auth.enabled && !auth.isAuthenticated
// The app reads the login state once at setup; a reload starts it with the key in place.
function reloadSignedIn() { location.reload() }
// The inbox's own data, polled with the session list so the Home count and the list agree.
const needsYouData = ref({ decisions: [], approvals: [] })
// Sessions with an open decision or approval. The list's own flag cannot tell those from a turn
// that simply ended, and the sidebar would say "Your turn" under a question.
provide('sessionsAsking', computed(() => new Set([...(needsYouData.value?.decisions || []), ...(needsYouData.value?.approvals || [])].filter(item => item.canAnswer).map(item => item.sessionId))))
const inboxCount = computed(() => answerCount({ sessions: sessions.value, ...needsYouData.value }))
// The requests the page repeats share one order: a refusal counts only when none of them was answered that
// was asked later. An order per list is not enough, because the projects are asked less often and their old
// refusal can arrive after the sessions have shown that the person is signed in (#927).
const signedInAnswers = inOrder()
async function repeated(ask) {
  const newest = signedInAnswers()
  try {
    const answer = await limited(signal => ask(signal, { stay: true }))
    newest()
    return answer
  } catch (e) {
    if (e?.status === 401 && newest()) signInEnded()
    throw e
  }
}
function signInEnded() {
  if (signedOut.value) return
  signedOut.value = true
  if (auth.enabled) auth.signInAgain()
}
async function refreshNeedsYou() {
  // An older backend has no /api/needs-you; the inbox then shows what the session flags say.
  const newest = needsYouAnswers()
  try {
    const answer = await repeated(api.needsYou)
    if (newest()) needsYouData.value = answer
  } catch { /* keep the last answer */ }
}
let refreshTimer
let stopResumeWatch
let unmounted = false
// Failures in a row. The notice about them stays until the list is there: as a toast it went away after
// six seconds, and what was left looked like an account without sessions.
const sessionFailures = ref(0), projectFailures = ref(0), projectsLoaded = ref(false), signedOut = ref(false)
let projectsDue = 0, projectsAsked = 0
const sessionAnswers = inOrder(), projectAnswers = inOrder(), needsYouAnswers = inOrder()
const problem = computed(() => loadProblem({ sessions: sessionFailures.value, projects: projectFailures.value, loaded: sessionsLoaded.value, projectsLoaded: projectsLoaded.value, signedOut: signedOut.value }))

const savedSidebar = loadSidebarLayout()
const sidebarWidth = ref(savedSidebar.width)
const sidebarCollapsed = ref(savedSidebar.collapsed)
const sidebarResizing = ref(false)
function rememberSidebar() { saveSidebarLayout({ width: sidebarWidth.value, collapsed: sidebarCollapsed.value }) }
function toggleSidebar() { sidebarCollapsed.value = !sidebarCollapsed.value; rememberSidebar() }
// Pointer capture keeps the drag alive over the terminal and the browser's VNC canvas, which
// would otherwise take the pointermove events as soon as the cursor crosses into them.
function startSidebarResize(event) {
  if (event.button !== 0) return
  event.preventDefault()
  event.currentTarget.setPointerCapture?.(event.pointerId)
  sidebarResizing.value = true
}
function onSidebarResize(event) {
  if (!sidebarResizing.value) return
  const left = event.currentTarget.parentElement?.getBoundingClientRect().left || 0
  sidebarWidth.value = clampSidebarWidth(event.clientX - left)
}
// Stored once the drag ends, not on every move: a drag fires dozens of events per second.
function stopSidebarResize(event) {
  if (!sidebarResizing.value) return
  sidebarResizing.value = false
  event.currentTarget.releasePointerCapture?.(event.pointerId)
  rememberSidebar()
}
function onSidebarResizeKey(event) {
  const step = event.shiftKey ? 64 : 16
  const next = { ArrowLeft: sidebarWidth.value - step, ArrowRight: sidebarWidth.value + step, Home: SIDEBAR_MIN, End: SIDEBAR_MAX }[event.key]
  if (next === undefined) return
  event.preventDefault()
  sidebarWidth.value = clampSidebarWidth(next)
  rememberSidebar()
}
function resetSidebarWidth() { sidebarWidth.value = SIDEBAR_DEFAULT; rememberSidebar() }

function sessionIdFromLocation() {
  const match = location.pathname.match(/^\/s\/([^/]+)\/?$/)
  if (match) {
    try { return decodeURIComponent(match[1]) } catch { return null }
  }
  return new URLSearchParams(location.search).get('session')
}

// Sessions and projects load on their own: joined, a failing project list also dropped every session,
// and the page then welcomed the person as if the account were empty (#906). `limited` and `inOrder`
// (lib/poll.js) say why no answer is waited for without end, and why some answers are left out.
async function refreshProjects(poll) {
  if (poll && (projectsAsked || Date.now() < projectsDue)) return
  const newest = projectAnswers()
  projectsAsked++
  try {
    const listed = await repeated(api.listProjects)
    if (!newest()) return
    projects.value = listed
    projectsLoaded.value = true; projectFailures.value = 0; projectsDue = 0
  } catch (e) {
    if (!newest()) return
    projectFailures.value++
    projectsDue = Date.now() + pollDelay(projectFailures.value)
  } finally { projectsAsked-- }
}
async function refreshSessions() {
  const newest = sessionAnswers()
  try {
    const [listed, order] = await Promise.all([repeated(api.listSessions), api.listSessionOrder ? repeated(api.listSessionOrder).catch(() => []) : [], refreshNeedsYou()])
    if (!newest()) return
    const prevSessions = sessions.value
    // Not "prevSessions is empty": a user without sessions of their own has an empty list on
    // every poll, and the first share would then be swallowed as if it were the page load.
    const loadedBefore = sessionsLoaded.value
    listedSessions.value = orderedSessions(listed, order)
    for (const id of withheld) {
      if (!listed.some(s => s.id === id && sessionCapabilities(s).canManage)) withheld.delete(id)
    }
    sessionsLoaded.value = true
    sessionFailures.value = 0
    signedOut.value = false
    forgetGoneSessions(listed.map(s => s.id))
    if (loadedBefore) for (const alert of detectAlerts(prevSessions, sessions.value)) showAlert(alert, selectSession)
  } catch (e) {
    if (!newest()) return
    sessionFailures.value++
  }
}
// Whoever waits for this wants to show a session; the projects follow when they are there.
function refresh({ poll = false } = {}) {
  void refreshProjects(poll)
  return refreshSessions()
}
// One timer that is set again after each answer, so that a hub in trouble is asked less and less often.
function schedulePoll() {
  clearTimeout(refreshTimer)
  // Asking again cannot bring back a sign-in that has ended.
  if (unmounted || signedOut.value) return
  refreshTimer = setTimeout(() => look({ poll: true }), pollDelay(sessionFailures.value))
}
async function look(how) { await refresh(how); schedulePoll() }
// Asks at once, also while an earlier attempt still hangs.
function loadAgain() {
  if (signedOut.value) return auth.enabled ? auth.login() : location.reload()
  void look()
}

function goHome() { initialUi.value = null; page.value = null; activeId.value = null }
function selectSession(id) { initialUi.value = null; page.value = null; activeId.value = id }
// New task keeps what the person wrote until they start or cancel it (#857): the page stays alive while
// another one is shown, and a new key is a new, empty page. `newEntry` is what this way in asks for.
const newKey = ref('own-0')
const newEntry = ref({ projectId: '', routine: false })
let newCount = 0, newTouched = false
function emptyNewTask() { newKey.value = `own-${++newCount}`; newTouched = false }
function markNewTouched() { newTouched = true }
// The task the guide has filled in is a page of its own beside the person's, empty while theirs shows.
const guideKey = ref('')
function openPage(name, projectId = '', routine = false) {
  // Every way into New session except the guide's own hand-off starts unattributed and without its task.
  // Left behind, a guide task's prompt, schedule and "started" mark rode along into the next
  // "+ Give an agent a task": an unintended recurring run, and the wrong card marked Started.
  if (name === 'new') {
    clearHandoff()
    guideKey.value = ''
    if (!newTouched) emptyNewTask()
    newEntry.value = { projectId, routine }
    mobileNavigationOpen.value = false
  }
  initialUi.value = null; page.value = name; activeId.value = null
}
function projectUpdated(project) {
  projects.value = projects.value.map(p => p.id === project.id ? project : p)
}
const sessionsFilter = ref('All')
function openSessions(filter = 'All') { openPage('sessions'); sessionsFilter.value = filter }
// Always the list, also from an open skill; with a session, its skills.
const skillsKey = ref(0)
function openSkills(session = null) {
  const target = skillsPath({ session })
  if (location.pathname + location.search !== target) history.pushState({}, '', target)
  skillsKey.value++
  openPage('skills')
}
provide('openSkills', openSkills)
// "New routine" is New task with the schedule already chosen.
function openRoutine() { openPage('new', '', true) }
function openEdit(id, field = '') { editId.value = id; editField.value = field; page.value = 'edit' }
function openDuplicate(id) { editId.value = id; page.value = 'duplicate' }
function openShare(id) { editId.value = id; page.value = 'share' }
// The skill a page wants to edit; the Skills tab opens its form and clears this, so that it happens once.
const skillToEdit = ref(null)
provide('skillToEdit', skillToEdit)
function openSettings(tab = SETTINGS_DEFAULT_TAB, skillId = null) { initialUi.value = null; skillToEdit.value = skillId; settingsTab.value = tab; page.value = 'settings' }
function closePage() { page.value = null; editId.value = null; clearHandoff() }
function clearHandoffFields() { newPrompt.value = ''; newMode.value = ''; newSchedule.value = ''; newTitle.value = ''; newScheduleHint.value = '' }
function clearHandoff() {
  clearHandoffFields()
  if (guideResume.value?.kind === 'task') guideResume.value = null
}

// The getting-started guide (#692). `guideResume` remembers where the guide was while the person
// is on a page it sent them to — { kind: 'demo' | 'settings' | 'task' | 'routines' | 'home', path, step } — so
// the bar there leads back. It belongs to that page only: navigating anywhere else drops it.
const guideState = ref(null)
const guideResume = ref(null)
const guideStep = ref(null)
const newPrompt = ref('')
const newMode = ref('')
const newSchedule = ref('')
// The guide names the tasks it hands over, so "Where to find my answer tomorrow" can point at a
// row on Home by its title: left empty, every one of them is listed as "Session".
const newTitle = ref('')
const newScheduleHint = ref('')
function openGuide() { initialUi.value = null; page.value = 'guide'; activeId.value = null }
async function updateGuide(state) { guideState.value = state; guideState.value = await saveGuideState(state) }
function closeGuide() { guideResume.value = null; closePage() }
function guideSettings(tab) { guideResume.value = { kind: 'settings', ...(guideStep.value || {}) }; openSettings(tab) }
function guideHome(target) {
  if (target === 'routines') openPage('routines')
  else goHome()
  guideResume.value = { kind: target === 'routines' ? 'routines' : 'home', ...(guideStep.value || {}) }
}
// `done` names what starting the task completes: a path's first task by default, or a
// ready-made task from the first screen (#700), which belongs to no path.
function guideNewSession({ prompt, mode, schedule, scheduleHint, title, path, step, done }) {
  openPage('new')
  guideKey.value = `guide-${++newCount}`
  guideResume.value = { kind: 'task', path, step, done: done || `${path}:started` }
  newPrompt.value = prompt
  newMode.value = mode === 'Scheduled' ? 'Scheduled' : ''
  newSchedule.value = mode === 'Scheduled' && schedule ? schedule : ''
  newTitle.value = title || ''
  newScheduleHint.value = mode === 'Scheduled' && scheduleHint ? scheduleHint : ''
}
// Cancelling the task the guide prefilled returns to the guide, at the step it came from.
// Only the guide position survives: the task itself is dropped with the form.
function closeNew() {
  const r = guideResume.value
  if (r?.kind !== 'task') { emptyNewTask(); closePage(); return }
  clearHandoff()
  guideResume.value = { kind: 'guide', path: r.path, step: r.step }
  openGuide()
}
async function guideOpenSession({ id, kind, path, step }) {
  guideResume.value = { kind: 'demo', demoKind: kind, id, path, step, asked: false, answered: false }
  await refresh()
  selectSession(id)
  initialUi.value = 'workspace'
}
const guideDemoSession = computed(() => guideResume.value?.kind === 'demo' ? sessions.value.find(s => s.id === guideResume.value.id) || null : null)
const onGuideDemo = computed(() => !page.value && !!guideResume.value && activeId.value === guideResume.value.id)
const showGuideBar = computed(() => {
  const r = guideResume.value
  if (!r || page.value === 'guide') return false
  if (r.kind === 'demo') return onGuideDemo.value || (r.demoKind === 'assistant' && !page.value && !activeId.value)
  if (r.kind === 'settings') return page.value === 'settings'
  if (r.kind === 'task') return page.value === 'new'
  if (r.kind === 'routines') return page.value === 'routines'
  return !page.value && !activeId.value
})
watch([page, activeId], () => { if (guideResume.value && page.value !== 'guide' && !showGuideBar.value) guideResume.value = null }, { flush: 'post' })
// Leaving New session any other way (browser Back, the sidebar, a session) drops the hand-off too.
watch(page, (now, before) => { if (before === 'new' && now !== 'new') clearHandoffFields() })
// The assistant demo's loop: its question appears in Needs you, and once it is gone again the
// person has answered it — the guide says so and moves on (#692, council S10).
watch(needsYouData, data => {
  const r = guideResume.value
  if (r?.kind !== 'demo' || r.demoKind !== 'assistant' || r.answered) return
  const open = (data?.decisions || []).some(d => d.sessionId === r.id)
  if (open && !r.asked) guideResume.value = { ...r, asked: true }
  else if (!open && r.asked) {
    guideResume.value = { ...r, answered: true }
    if (guideState.value) void updateGuide(markDone(guideState.value, 'assistant:answered'))
  }
})
function continueGuide() {
  const r = guideResume.value
  guideResume.value = r ? { ...r, step: nextStep(r.path, r.step) || r.step } : null
  openGuide()
}
provide('openGuide', openGuide)
// LicenseGate sits several levels deep (share dialog inside TerminalView, share controls inside
// a library row); threading `isAdmin` and a navigation callback through every prop list would
// couple panes that have nothing to do with licensing. Injected instead.
provide('isAdmin', isAdmin)
provide('openSettings', openSettings)
provide('refreshSessions', () => refresh())
async function resume(id) { await api.resumeSession(id); await refresh(); selectSession(id) }
// The card already made the call; the list has to pick up the new mode before the session page
// renders it, or the key'd TerminalView would keep showing the autonomous header.
async function converted(id, surface) { await refresh(); selectSession(id); initialUi.value = surface || null }
async function pause(id) {
  try {
    await saveBefore('Pause', version => version ? api.pauseSession(id, version) : api.pauseSession(id))
  } catch (error) { await progressDialog.value?.ask('', error.message || 'Pause failed') }
  await refresh()
}
const deleteDialog = ref(null)
function remove(id) {
  const session = sessions.value.find(item => item.id === id)
  deleteDialog.value.open({
    title: `Delete session “${session?.title || id}”?`, action: 'Delete session', focusAfter: '[data-new-task], .rail-task, [data-phone-new]', cancel: 'Keep', danger: true,
    message: 'Any running work stops. The conversation and files are deleted. Any running child sessions keep running.' +
      (session?.mode === 'Scheduled' ? ' The schedule is removed.' : ''),
    run: async () => {
      await api.deleteSession(id)
      if (activeId.value === id) activeId.value = null
      await refresh()
    }
  })
}
// From the Inbox's old failures, which has asked already and named every session.
async function removeMany(ids) {
  try { for (const id of ids) await api.deleteSession(id) }
  catch (e) { notify({ kind: 'error', text: `Not every session could be deleted: ${readableError(e)}` }) }
  await refresh()
}
async function created(session, ui) {
  const task = guideResume.value?.kind === 'task' ? guideResume.value : null
  if (task && guideState.value) void updateGuide(markDone(guideState.value, task.done))
  guideResume.value = null
  closePage(); await refresh(); initialUi.value = ui || null; activeId.value = session.id
}

// A start that finishes after the person has gone elsewhere must not take them away from there.
async function newCreated(session, ui) {
  const here = page.value === 'new' && !guideKey.value
  emptyNewTask()
  if (here) await created(session, ui)
  else await refresh()
}

// A start that was still open when the page was reloaded (docs/session-creation.md). Its session is opened after the
// load, unless the person has gone somewhere since. Later, when the page is looked at again, it is only named.
const OPEN_START = 'open-start'
function recoverOpenStarts({ loaded = false } = {}) {
  const at = () => [page.value, activeId.value].join(), before = at()
  // One notice, which the next outcome replaces; closed, an unknown start is not brought up again.
  const say = (kind, text) => notify({ kind, text, sticky: true, key: OPEN_START })
  void recoverStarts(api, async ({ outcome, session, routine }) => {
    if (outcome === 'unknown') return say('warn', `It is not known yet whether your last ${routine ? 'routine was saved' : 'task was started'}. ${routine ? 'Saving' : 'Starting'} it again in this tab is safe: it does not count twice.`)
    clearToast(OPEN_START)
    if (outcome === 'deleted') return say('info', `Your last ${routine ? 'routine had been saved' : 'task had started'} and has been deleted since.`)
    await refresh()
    const open = loaded && at() === before
    if (open) selectSession(session.id)
    say('info', `“${session.title || 'Session'}” ${routine ? 'was saved' : 'had started'} before the page was reloaded.${open ? '' : ' It is in your list.'}`)
  })
}

// Derives page + settings tab + session from the URL, on load and on every popstate.
function restoreLocation() {
  initialUi.value = null
  const tab = settingsTabFromPath(location.pathname)
  if (tab) {
    // Aliases (`/account` from the git OAuth redirect) and unknown tabs are rewritten to the
    // canonical path in place, so that reload and the back button land on the same tab. The
    // query string must survive: AccountDialog reads the `?git=` marker only after it mounts.
    const canonical = settingsPath(tab)
    if (location.pathname !== canonical) history.replaceState({}, '', canonical + location.search)
    settingsTab.value = tab
    page.value = 'settings'
    // The active session is left untouched: closing the settings returns to it.
    return
  }
  const named = pageFromPath(location.pathname)
  if (named) { page.value = named; activeId.value = null; return }
  page.value = null
  activeId.value = sessionIdFromLocation()
}

// The search field lives in the sidebar but opens on demand (#783): a row that is empty nearly all
// the time pushed the sessions down. Reaching it may first have to bring the sidebar back:
// collapsed on a desktop, or hidden behind an open session on a phone.
const searchOpen = ref(false)
const searchButton = ref(null)
async function openSearch() {
  if (sidebarCollapsed.value) toggleSidebar()
  if (phone.value) openNavigation()
  searchOpen.value = true
  await nextTick()
  searchBox.value?.focus()
}
// Escape clears the filter with the field: a filter left on behind a hidden field would make
// sessions look deleted.
async function closeSearch() {
  query.value = ''
  searchOpen.value = false
  await nextTick()
  searchButton.value?.focus()
}
function onSearchBlur(event) {
  if (!query.value && !event.currentTarget.contains(event.relatedTarget)) searchOpen.value = false
}
function onKey(e) {
  // A pending form disables its focused control. Escape can then reach the drawer underneath.
  if (document.querySelector('dialog[open]')) return
  if (e.key === 'Escape' && drawerOpen.value) { closeNavigation(); return }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); void openSearch() }
}

// Landing point of the license-service checkout redirect: activate the license
// that came back in the URL, then show the users tab so the effect is visible.
async function handleLicenseReturn() {
  if (location.pathname !== '/license/activate') return false
  const params = new URLSearchParams(location.search)
  const token = params.get('license')
  // Replace, not push: the entry behind us is the shop, and a reload must not re-activate.
  history.replaceState({}, '', settingsPath('users'))
  if (token) {
    try {
      await api.activateLicense(token)
      notify({ kind: 'ok', text: 'Enterprise license activated ✓ — all seats are licensed now.' })
    } catch (e) {
      // Sticky: the person has to act on it (retry, or contact the shop), so it must not time out.
      notify({ kind: 'error', sticky: true, text: `The license could not be activated: ${readableError(e)}` })
    }
  } else if (params.get('checkout') === 'pending') {
    notify({ kind: 'warn', sticky: true, text: 'Payment is still processing — you will receive the license key by email; activate it under Settings → License.' })
  }
  openSettings('users')
  return true
}

watch([activeId, page, settingsTab], () => { mobileNavigationOpen.value = false })
function closeNavigation() {
  mobileNavigationOpen.value = false
  const opener = drawerOpener
  drawerOpener = null
  // After the page behind has stopped being inert; an inert element cannot take the focus.
  void nextTick(() => (opener?.isConnected && opener !== document.body ? opener : document.querySelector('[data-navigation-toggle]'))?.focus())
}
const LIST_PAGES = ['sessions', 'routines']
const onListPage = computed(() => LIST_PAGES.includes(page.value) || !page.value && !activeId.value)
const pageLabel = computed(() => page.value === 'settings' ? 'Settings' : page.value === 'usage' ? 'Usage & cost' : page.value === 'skills' ? 'Skills' : page.value === 'sessions' ? 'All sessions'
  : page.value === 'routines' ? 'Routines'
  : page.value === 'new' ? 'New task' : page.value === 'admin' ? 'Admin' : page.value === 'guide' ? 'Getting started' : page.value ? 'Open AgentHub'
  : activeSession.value?.waitingForFiles ? WAITING_FOR_FILES : 'Inbox')

// The URL follows the state, never the other way round (except in restoreLocation). Only the
// pathname is compared: a `?git=` or legacy `?session=` query on the same path must not push a
// second entry before the component that reads it has mounted.
watch([page, settingsTab, activeId], ([current, tab, id]) => {
  const target = current === 'settings' ? settingsPath(tab) : pagePath(current) || (id ? `/s/${encodeURIComponent(id)}` : '/')
  // A page with addresses below its own has set the right one already.
  if (current === 'skills' && pageFromPath(location.pathname) === current) return
  if (location.pathname !== target) history.pushState({}, '', target)
})

onMounted(async () => {
  phoneQuery = window.matchMedia?.('(max-width: 760px)')
  if (phoneQuery) { followPhone(); phoneQuery.addEventListener?.('change', followPhone) }
  if (needsLogin || sharedToken) return
  if (!(await handleLicenseReturn())) restoreLocation()
  recoverOpenStarts({ loaded: true })
  window.addEventListener('popstate', restoreLocation)
  window.addEventListener('keydown', onKey)
  // Together: the Inbox shows until both are known, and on a first visit the guide should come first.
  // The polling does not wait for the guide.
  const loaded = look()
  // A hidden tab's interval is throttled to once a minute; coming back shows the current list at once.
  stopResumeWatch = watchResume(() => { if (!signedOut.value) { void look(); recoverOpenStarts() } })
  const [guide] = await Promise.all([loadGuideState(), loaded])
  guideState.value = guide.state
  // Only from Home: a link to a session or a settings page is where the person meant to go.
  // Not after a failed load either: an empty list then says nothing about the person.
  if (sessionsLoaded.value && !page.value && !activeId.value && shouldAutoOpen({ stored: guide.stored, sessions: sessions.value })) {
    openGuide()
    // Shown once is enough (#783): without a stored state it came back until a path or Skip was chosen.
    void saveGuideState(guide.state)
  }
  try {
    const access = await api.adminAccess()
    isAdmin.value = access.isAdmin
    // Strictly false: an older backend does not send the field, and must not show the notice.
    noAdminUser.value = access.adminDesignated === false ? (access.user || '') : ''
    singleUserOwnerData.value = Array.isArray(access.singleUserOwnerData) ? access.singleUserOwnerData : []
  } catch {}
})

onBeforeUnmount(() => {
  phoneQuery?.removeEventListener?.('change', followPhone)
  window.removeEventListener('popstate', restoreLocation)
  window.removeEventListener('keydown', onKey)
  unmounted = true
  clearTimeout(refreshTimer)
  stopResumeWatch?.()
})
</script>
<template>
  <SharedSessionView v-if="sharedToken" :token="sharedToken" />
  <ApiKeyLogin v-else-if="needsLogin && auth.mode === 'apiKey'" @signed-in="reloadSignedIn" />
  <div v-else-if="needsLogin" class="login"><div class="login-card"><h1>Open AgentHub</h1><p>Please sign in to manage your agent sessions.</p><button class="primary" @click="auth.login()">Sign in</button></div></div>
  <div v-else class="shell" :class="{ 'session-open': activeSession && !activeSession.waitingForFiles && !page, 'mobile-navigation-open': mobileNavigationOpen, 'side-collapsed': sidebarCollapsed, 'side-resizing': sidebarResizing }"
    :style="{ '--side-width': `${sidebarWidth}px` }">
    <aside class="side" id="app-sidebar" data-sidebar :role="drawerOpen ? 'dialog' : null" :aria-modal="drawerOpen ? 'true' : null" :aria-label="drawerOpen ? 'Sessions and navigation' : null">
      <div class="brand"><button type="button" class="brand-home" aria-label="Open AgentHub — Inbox" @click="goHome"><BrandMark /><span>Open AgentHub</span></button>
        <button type="button" class="icon-btn side-toggle" data-sidebar-collapse aria-controls="app-sidebar" aria-expanded="true" title="Hide sidebar" aria-label="Hide sidebar" @click="toggleSidebar"><NavIcon name="collapse" /></button>
        <button v-if="phone" ref="drawerClose" type="button" class="icon-btn" title="Close navigation" aria-label="Close navigation" data-drawer-close-nav @click="closeNavigation"><NavIcon name="close" /></button></div>
      <div class="task-row"><button class="primary task-btn" data-new-task @click="openPage('new')"><NavIcon name="plus" />New task</button>
        <button ref="searchButton" type="button" class="search-btn" title="Find a session (⌘K)" aria-label="Find a session" :aria-expanded="searchOpen ? 'true' : 'false'" data-search-toggle @click="searchOpen ? closeSearch() : openSearch()"><NavIcon name="search" /></button></div>
      <div v-if="searchOpen" class="side-search" data-side-search @keydown.esc.stop="closeSearch" @focusout="onSearchBlur">
        <SessionSearch ref="searchBox" v-model="query" :sessions="sessions" @select="selectSession" /></div>
      <nav class="nav" aria-label="Main">
        <button v-for="item in NAV" :key="item.key" type="button" class="nav-item" :class="{ on: navOn(item.key) }" :aria-current="navOn(item.key) ? 'page' : null"
          :data-nav="item.key" @click="navigate(item.key)"><span>{{ item.label }}</span><span v-if="item.key === 'inbox' && inboxCount" class="wait-badge" data-nav-needs-you :title="`${inboxCount} question(s) for you`">{{ inboxCount }}</span></button>
      </nav>
      <ProjectSidebar class="side-sessions" :projects="projects" :sessions="sessions" :active="activeId" :query="query" @new="openPage('new', $event)" @select="selectSession" @remove="remove" @resume="resume" @pause="pause" @edit="openEdit" @duplicate="openDuplicate" @share="openShare" @projects-changed="refresh" />
      <!-- The account sits at the foot of the sidebar (#648), where the person looks for it; what
           belongs to it is in its menu (#783). -->
      <div class="side-account" data-side-account>
        <AccountMenu @profile="openSettings('profile')" />
        <button type="button" class="icon-btn settings-btn" :class="{ on: page === 'settings' }" title="Settings" aria-label="Settings" data-open-settings @click="openSettings('connections')"><NavIcon name="settings" /></button>
      </div>
      <AppVersion class="side-version" />
      <div class="side-resize" role="separator" tabindex="0" data-sidebar-resize aria-label="Sidebar width" aria-orientation="vertical" aria-controls="app-sidebar"
        :aria-valuemin="SIDEBAR_MIN" :aria-valuemax="SIDEBAR_MAX" :aria-valuenow="sidebarWidth" title="Drag to resize · double-click to reset"
        @pointerdown="startSidebarResize" @pointermove="onSidebarResize" @pointerup="stopSidebarResize" @pointercancel="stopSidebarResize"
        @keydown="onSidebarResizeKey" @dblclick="resetSidebarWidth"></div>
    </aside>
    <!-- A collapsed sidebar leaves a rail rather than nothing (#648): with the top bar gone, the
         way back to the sidebar, Home, search, Settings and the profile has to stay on screen. -->
    <nav v-if="sidebarCollapsed" class="rail" aria-label="Navigation" data-sidebar-rail>
      <button type="button" class="icon-btn" data-sidebar-expand aria-controls="app-sidebar" aria-expanded="false" title="Show sidebar" aria-label="Show sidebar" @click="toggleSidebar"><NavIcon name="expand" /></button>
      <button type="button" class="icon-btn rail-task" title="New task" aria-label="New task" @click="openPage('new')"><NavIcon name="plus" /></button>
      <button type="button" class="icon-btn" title="Find a session (⌘K)" aria-label="Find a session" data-rail-search @click="openSearch"><NavIcon name="search" /></button>
      <button v-for="item in NAV" :key="item.key" type="button" class="icon-btn rail-item" :class="{ on: navOn(item.key) }" :title="item.label" :aria-current="navOn(item.key) ? 'page' : null"
        :aria-label="item.key === 'inbox' && inboxCount ? `${item.label}, ${inboxCount} question(s) for you` : item.label" @click="navigate(item.key)"><NavIcon :name="item.key" /><span v-if="item.key === 'inbox' && inboxCount" class="wait-badge rail-badge" aria-hidden="true">{{ inboxCount }}</span></button>
      <span class="spacer"></span>
      <button type="button" class="icon-btn" :class="{ on: page === 'settings' }" title="Settings" aria-label="Settings" @click="openSettings('connections')"><NavIcon name="settings" /></button>
      <AccountMenu compact @profile="openSettings('profile')" />
    </nav>
    <!-- On a phone the sidebar is a drawer over the page on every page (council S7); stacked above
         Home or Settings it left the sessions list about one row high. -->
    <div v-if="mobileNavigationOpen" class="scrim" aria-hidden="true" data-navigation-scrim @click="closeNavigation"></div>
    <div class="main" :inert="drawerOpen">
      <div v-if="auth.insecure" class="banner error" role="alert" data-insecure-dev-banner>
        <span>Insecure development mode: there is no login, and anyone who can reach this instance acts as admin. Configure OIDC or an API key before exposing it.</span>
      </div>
      <div v-if="noAdminUser" class="banner warn" role="status" data-no-admin-banner>
        <span>No administrator is designated, so nobody can open the admin area. The operator designates one in the Helm values,
          e.g. <code>ee.admins: "{{ noAdminUser }}"</code> for you, and upgrades the release.</span>
      </div>
      <div v-for="d in singleUserOwnerData" :key="d.owner" class="banner warn" role="status" data-single-user-owner-banner>
        <span>Data from API-key mode is under the name <code>{{ d.owner }}</code> ({{ d.sessions }} session(s), {{ d.projects }} project(s)).
          It is visible to the identity-provider user with the same username. Check it before that username can sign in,
          or hand it over to its owner under Admin → Users &amp; seats.</span>
      </div>
      <!-- The status element stays in the page, so that the notice is read out once, not with every attempt. -->
      <div role="status" data-load-status>
        <div v-if="problem" class="banner warn" data-load-problem><span>{{ problem.text }}</span>
          <button type="button" data-load-again @click="loadAgain">{{ problem.action }}</button></div>
      </div>
      <GuideReturnBar v-if="showGuideBar" :resume="guideResume" :session="guideDemoSession" :on-session="onGuideDemo"
        @back="openGuide" @continue="continueGuide" @home="goHome" @close="guideResume = null" />
      <ToastHost />
      <ProgressWarning ref="progressDialog" />
      <section class="content">
        <!-- Only the person's own page is kept: beside it, the second task from the guide pushed it out. -->
        <div v-show="page === 'new'" class="page">
          <KeepAlive :max="1"><NewSessionDialog v-if="page === 'new' && !guideKey" :key="newKey" :entry="newEntry" embedded @project-updated="projectUpdated" :projects="projects" @touched="markNewTouched" @close="closeNew" @started="refresh" @created="newCreated" /></KeepAlive>
          <NewSessionDialog v-if="page === 'new' && guideKey" :key="guideKey" :entry="newEntry" embedded @project-updated="projectUpdated" :projects="projects" :initial-prompt="newPrompt" :initial-mode="newMode" :initial-schedule="newSchedule" :initial-title="newTitle" :initial-schedule-hint="newScheduleHint" @close="closeNew" @started="refresh" @created="created" />
        </div>
        <template v-if="page === 'new'"></template>
        <SettingsView v-else-if="page === 'settings'" :initial-tab="settingsTab" :is-admin="isAdmin" @navigate="settingsTab = $event" @close="closePage" />
        <AdminView v-else-if="page === 'admin'" @close="closePage" />
        <div v-else-if="page === 'guide' && guideState" class="page"><OnboardingGuide :state="guideState" :resume="guideResume" :sessions="sessions"
          @update="updateGuide" @step="guideStep = $event" @close="closeGuide" @settings="guideSettings" @home="guideHome" @new="guideNewSession" @open-session="guideOpenSession" @demo-started="guideOpenSession" /></div>
        <div v-else-if="page === 'edit' && editSession" class="page"><EditSessionDialog @project-updated="projectUpdated" :key="editSession.id" :field="editField" embedded :session="editSession" :projects="projects" @close="closePage" @updated="created" /></div>
        <div v-else-if="page === 'duplicate' && editSession" class="page"><DuplicateSessionDialog :key="editSession.id" embedded :session="editSession" :projects="projects" @close="closePage" @duplicated="created" /></div>
        <div v-else-if="page === 'share' && editSession" class="page"><ShareSessionDialog :key="editSession.id" embedded :session="editSession" @close="closePage" /></div>
        <StartFilesWaiting v-else-if="activeSession?.waitingForFiles" :key="activeSession.id" :session="activeSession"
          :transfer="transfers.get(activeSession.id)" @deliver="(action, file) => deliver(transfers.get(activeSession.id), action, file)"
          @delete="remove(activeSession.id)" @resume="resume(activeSession.id)" />
        <TerminalView @runtime-updated="refresh" @transferred="refresh" v-else-if="activeSession" :key="activeSession.id" :session="activeSession" :initial-ui="initialUi"
          :show-title="sidebarCollapsed" :navigation-open="mobileNavigationOpen" @navigation="openNavigation" @resume="resume" @pause="pause" @edit="openEdit" @duplicate="openDuplicate" @converted="converted" />
        <SessionsView v-else-if="sessionsLoaded && (page === 'sessions' || page === 'routines')" :key="page" :routines="page === 'routines'" :initial-filter="sessionsFilter" :sessions="sessions" :projects="projects" :query="query" @select="selectSession" @new="page === 'routines' ? openRoutine() : openPage('new')" @remove="remove" @resume="resume" @pause="pause" @edit="openEdit" @duplicate="openDuplicate" @converted="converted" @clear-query="query = ''; searchOpen = false" />
        <SkillsPage v-else-if="page === 'skills'" :key="skillsKey" />
        <UsageView v-else-if="page === 'usage'" />
        <p v-else-if="activeId && sessionsLoaded" role="status" class="page">This session is unavailable or is not shared with this account. Sign in with the invited account or ask the owner for access.</p>
        <div v-else-if="!sessionsLoaded" class="page" data-sessions-pending><p v-if="!problem">Loading your sessions…</p></div>
        <HomeView v-else :sessions="sessions" :projects="projects" :needs-you="needsYouData" @changed="refresh" @select="selectSession" @sessions="openSessions" @new="openPage('new')" @remove-many="removeMany" />
      </section>
      <!-- Pages other than a session have no session bar; on a phone this one holds the way to the
           navigation, in the same place. -->
      <nav v-if="!(activeSession && !activeSession.waitingForFiles && !page)" class="phone-bar" aria-label="Navigation" data-phone-bar>
        <button type="button" class="phone-nav" data-navigation-toggle aria-controls="app-sidebar" :aria-expanded="mobileNavigationOpen ? 'true' : 'false'"
          :aria-label="`${pageLabel} — sessions and navigation`" @click="openNavigation">
          <NavIcon name="menu" /><span class="phone-page">{{ pageLabel }}</span><span v-if="inboxCount" class="wait-badge" :title="`${inboxCount} question(s) for you`">{{ inboxCount }}</span></button>
        <template v-if="onListPage">
          <span class="spacer"></span>
          <button type="button" class="primary phone-task" data-phone-new @click="page === 'routines' ? openRoutine() : openPage('new')"><NavIcon name="plus" />{{ page === 'routines' ? 'New routine' : 'New task' }}</button>
          <button type="button" class="search-btn" aria-label="Find a session" data-phone-search @click="openSearch"><NavIcon name="search" /></button>
        </template>
      </nav>
    </div>
  </div>
  <ActionDialog ref="deleteDialog" />
</template>
<style scoped>
.login { height: 100%; display: flex; align-items: center; justify-content: center; }
.login-card { max-width: 380px; padding: 30px; border: 1px solid var(--border-2); border-radius: var(--radius-lg); background: var(--panel); text-align: center; }
.login-card h1 { font-size: 24px; margin: 0 0 8px; }
.login-card p { color: var(--muted-2); margin: 0 0 18px; }
.shell { height: 100%; display: flex; }

.side { position: relative; width: var(--side-width, 264px); flex-shrink: 0; background: var(--sidebar); display: flex; flex-direction: column; padding: 18px 14px 12px; min-height: 0; }
.shell.side-collapsed .side { display: none; }
.side-resize { position: absolute; top: 0; right: -4px; bottom: 0; width: 8px; cursor: col-resize; touch-action: none; z-index: 5; }
.side-resize:hover, .side-resize:focus-visible, .shell.side-resizing .side-resize { background: linear-gradient(to right, transparent 3px, var(--accent) 3px, var(--accent) 5px, transparent 5px); outline: none; }
/* The text under a fast drag would otherwise be selected line by line across the whole page. */
.shell.side-resizing { cursor: col-resize; user-select: none; }
.brand { display: flex; align-items: center; gap: 2px; padding: 0 0 14px; }
.brand-home { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; padding: 4px 8px; border: 0; border-radius: 10px; background: none; }
.brand-home:hover { background: none; }
.brand-home > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--display); font-weight: 600; font-size: 18px; color: var(--strong); }
.brand .icon-btn { width: 32px; height: 32px; }
.task-row { display: flex; gap: 8px; flex: none; margin-bottom: 16px; }
.search-btn { flex: none; display: grid; place-items: center; width: 46px; min-height: 46px; padding: 0; border: 0; background: var(--soft); color: var(--text); }
.search-btn:hover { background: color-mix(in srgb, var(--accent) 18%, var(--soft)); }
.task-btn { display: flex; align-items: center; justify-content: center; gap: 8px; flex: 1; min-height: 46px; font-size: 15px; font-weight: 600; white-space: nowrap; }
.nav { display: flex; flex-direction: column; flex: none; gap: 2px; margin-bottom: 16px; }
.nav-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 40px; padding: 0 12px; border: none; background: none; border-radius: 10px; color: var(--text); font-weight: 500; font-size: 15px; text-align: left; }
.nav-item:hover { color: var(--text); background: color-mix(in srgb, var(--soft) 45%, var(--sidebar)); }
.nav-item.on { background: var(--soft); font-weight: 600; }
.wait-badge { min-width: 24px; padding: 2px 7px; border-radius: 99px; background: var(--ask-strong); color: var(--on-ask-strong); font-size: 13px; font-weight: 700; line-height: 1.35; text-align: center; }
.side-sessions { flex: 1; min-height: 0; overflow-y: auto; }
.side-search { flex: none; margin: 0 0 12px; }
.side-search :deep(.search-wrap) { max-width: none; }
.side-search :deep(.search) { background: var(--input); }
.side-search :deep(.search input) { padding: 8px 0; font-size: 14px; }
.side-account { display: flex; align-items: center; gap: 4px; flex: none; padding-top: 8px; }
.settings-btn { width: 40px; height: 40px; }
.side-version { flex: none; padding: 4px 8px 0; }
.scrim, .phone-bar { display: none; }
.phone-task { display: inline-flex; align-items: center; gap: 8px; min-height: 46px; font-size: 15px; font-weight: 600; white-space: nowrap; }
.rail { width: 56px; flex-shrink: 0; display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 14px 0 12px; background: var(--sidebar); }
.rail-item { position: relative; }
.rail .rail-task, .rail .rail-task:hover { background: var(--accent); color: var(--on-accent); }
.rail .rail-task:hover { background: var(--accent-2); }
.rail-badge { position: absolute; top: -3px; right: -5px; min-width: 18px; padding: 0 5px; font-size: 11px; }

.main { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.spacer { flex: 1; }
.icon-btn { width: 34px; height: 34px; border-radius: 10px; border: none; background: none; display: flex; align-items: center; justify-content: center; color: var(--muted); font-size: 16px; padding: 0; }
.icon-btn:hover { background: color-mix(in srgb, var(--soft) 45%, var(--sidebar)); color: var(--text); }
.icon-btn.on { background: var(--soft); color: var(--text); }
.banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 24px; font-size: 13px; font-weight: 600; border-bottom: 1px solid var(--border); }
.banner button { flex: none; }
.banner.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 8%, transparent); }
.banner.warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 8%, transparent); }
.banner.error { color: var(--danger); background: color-mix(in srgb, var(--danger) 8%, transparent); }
.content { display: flex; flex: 1; min-width: 0; min-height: 0; }
.page { display: flex; flex: 1; min-width: 0; }

@media (max-width: 760px) {
  /* On a phone the sidebar is the stacked navigation that the Sessions button opens, so the
     desktop width and the collapsed choice do not apply; a collapsed desktop layout must not
     leave a phone with no way to reach the session list. */
  .shell.side-collapsed .side { display: flex; }
  .side-resize, .side-toggle, .rail { display: none; }
  /* Touch targets on a phone are 44 px (#654). */
  .side .icon-btn, .brand-home, .task-btn, .nav-item, .phone-nav { min-height: 44px; min-width: 44px; }
  .side-search :deep(.search) { min-height: 44px; box-sizing: border-box; }
  .side-search :deep(.search input) { min-height: 44px; padding-block: 0; font-size: 16px; }
  .shell { flex-direction: column; }
  /* A drawer over the page, opened from the bar's ☰; closed, it takes no room at all. */
  .shell .side, .shell.side-collapsed .side { display: none; }
  .shell.mobile-navigation-open .side { display: flex; position: fixed; inset: 0 auto 0 0; z-index: 66; width: min(340px, 88vw); max-height: none;
    padding-bottom: calc(12px + env(safe-area-inset-bottom, 0px)); border-right: 1px solid var(--border); box-shadow: 0 16px 48px var(--shadow-lg); }
  .scrim { display: block; position: fixed; inset: 0; z-index: 65; background: var(--overlay); }
  .phone-bar { display: flex; flex: none; align-items: center; gap: 8px; padding: 5px 8px calc(5px + env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--border); background: var(--bg); }
  .phone-nav { min-width: 0; display: inline-flex; align-items: center; gap: 10px; padding: 0 12px; border: none; border-radius: 10px; background: none; color: var(--text); font-size: 16px; }
  .phone-page { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--display); font-size: 14px; font-weight: 700; }
}
</style>
