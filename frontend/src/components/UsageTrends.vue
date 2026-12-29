<script setup>
import { computed, ref } from 'vue'
import { calendar, grouped } from '../lib/periods.js'
import { totalTokens } from '../lib/usage.js'

const props = defineProps({ records: Array, dates: Object, unit: String })
const table = ref(false)
const periods = computed(() => grouped(props.records, r => r.bucket, calendar(props.dates, props.unit)))
const months = computed(() => grouped(props.records, r => r.month, calendar(props.dates, 'month')))
const dimensions = { sessionId: 'Sessions', project: 'Projects', model: 'Configured models', agent: 'Agents' }
const dimension = ref('sessionId')
const leaders = computed(() => grouped(props.records, r => r[dimension.value])
  .sort((a,b) => totalTokens(b) - totalTokens(a)).slice(0, 5))
const cost = row => row.apiCostUsd
const money = new Intl.NumberFormat(undefined, { style:'currency', currency:'USD', maximumFractionDigits:4 })
const number = n => n.toLocaleString()
const charts = [
  { title: 'Reported API cost', value: cost, format: n => money.format(n), keys: ['apiCostUsd'] },
  { title: 'Tokens', value: totalTokens, format: number, keys: ['apiTokens', 'subscriptionTokens', 'otherTokens'] }
]
const maximum = computed(() => charts.map(c => periods.value.reduce((n,r) => Math.max(n,c.value(r)),0)))
const label = (id, unit) => new Date(id).toLocaleDateString(undefined, {
  timeZone:'UTC', month:'short', year:'2-digit', day:unit === 'month' ? undefined : 'numeric'
})
const selected = ref(periods.value.length - 1)
const active = computed(() => periods.value[selected.value] || periods.value[0])
function point(event) {
  const box = event.currentTarget.getBoundingClientRect()
  selected.value = Math.max(0, Math.min(periods.value.length - 1, Math.floor((event.clientX - box.left) / box.width * periods.value.length)))
}
</script>

<template>
  <section class="card trends">
    <div class="line">
      <strong>Usage by {{ unit }}</strong>
      <button type="button" @click="table = !table">{{ table ? 'Show charts' : 'Show as table' }}</button>
    </div>
    <template v-if="!table">
      <label class="readout" aria-live="polite">
        <strong>Selected {{ unit }} · {{ unit === 'week' ? 'Week of ' : '' }}{{ label(active.id, unit) }}</strong>
        <span><i class="apiTokens"></i>API {{ number(active.apiTokens) }} · {{ money.format(cost(active)) }}</span>
        <span><i class="subscriptionTokens"></i>Subscription {{ number(active.subscriptionTokens) }}</span>
        <span><i class="otherTokens"></i>Other {{ number(active.otherTokens) }}</span>
        <input v-if="periods.length > 1" type="range" min="0" :max="periods.length-1" v-model.number="selected"
          :aria-label="'Selected ' + unit" :aria-valuetext="label(active.id,unit)">
      </label>
      <div class="charts">
        <div v-for="(chart,i) in charts" :key="chart.title">
          <div class="line">{{ chart.title }} <b>{{ chart.format(maximum[i]) }} peak</b></div>
          <div class="plot" :class="{ daily: unit === 'day' }" aria-hidden="true" @pointermove="point" @click="point">
            <div v-for="(row,index) in periods" :key="row.id" class="column" :class="{ active:index === selected }">
              <small v-if="periods.length <= 3">{{ chart.format(chart.value(row)) }}</small>
              <span v-for="key in chart.keys" :key="key" :class="key"
                :style="{height: (100 * row[key] / (maximum[i] || 1)) + '%'}"></span>
            </div>
          </div>
          <div class="line muted" v-if="periods.length > 3"><span>0 · {{ label(periods[0].id,unit) }}</span>
            <span v-if="periods.length > 1">{{ label(periods.at(-1).id,unit) }}</span>
          </div>
          <div v-else class="labels"><span v-for="r in periods" :key="r.id">{{ label(r.id,unit) }}</span></div>
        </div>
      </div>
      <p class="muted">Subscription tokens count against plan limits. No exact subscription cost is available.</p>
    </template>
    <div class="line">
      <strong>Top five by tokens</strong>
      <select aria-label="Rank by" v-model="dimension">
        <option v-for="(name,key) in dimensions" :key="key" :value="key">{{ name }}</option>
      </select>
    </div>
    <table>
      <thead><tr><th>{{ dimensions[dimension] }}</th><th>Tokens</th><th>API cost</th></tr></thead>
      <tbody>
        <tr v-for="row in leaders" :key="row.id">
          <th scope="row">{{ dimension === 'sessionId' ? row.title || 'Untitled session' : row.id || (dimension === 'project' ? 'No project' : 'Unknown') }}
            <div class="rank" :style="{width:100 * totalTokens(row) / (totalTokens(leaders[0]) || 1) + '%'}"></div>
          </th>
          <td>{{ number(totalTokens(row)) }}</td><td>{{ row.apiSessionCount ? money.format(cost(row)) : '—' }}</td>
        </tr>
      </tbody>
    </table>
    <div v-for="kind in table && unit !== 'month' ? [unit,'month'] : ['month']" :key="kind" class="scroll" :class="{ compact: !table }">
      <table>
        <caption>{{ kind === 'month' ? 'Month by month' : kind === 'week' ? 'Week starting Monday' : 'Daily usage' }}</caption>
        <thead><tr><th>Period</th><th>API cost</th><th>API tokens</th><th>Subscription tokens</th><th>Other tokens</th><th>Total tokens</th></tr></thead>
        <tbody>
          <tr v-for="r in kind === 'month' ? months : periods" :key="r.id">
            <th scope="row">{{ label(r.id,kind) }}</th>
            <td data-label="API cost">{{ money.format(cost(r)) }}</td><td data-label="API tokens">{{ number(r.apiTokens) }}</td>
            <td data-label="Subscription tokens">{{ number(r.subscriptionTokens) }}</td>
            <td data-label="Other tokens">{{ number(r.otherTokens) }}</td><td data-label="Total tokens">{{ number(totalTokens(r)) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.trends { display:grid; grid-template-columns:minmax(0,1fr); gap:14px; padding:16px; font-size:14px; font-variant-numeric:tabular-nums; }
.line,.readout { display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between; }
.charts { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:18px; }
.plot { display:flex; height:120px; border-bottom:1px solid var(--muted-2); margin:8px 0; }
.labels { display:flex; text-align:center; font-size:12px; }
.labels span { flex:1; }
.column small { position:absolute; bottom:100%; font-size:12px; }
.daily .column span { width:100%; max-width:none; }
.plot:has(small) { margin-top:26px; }
.column { position:relative; flex:1; display:flex; flex-direction:column-reverse; align-items:center; }
.column.active { background:color-mix(in srgb,var(--accent) 10%,transparent); }
.column span { width:80%; max-width:64px; }
.apiCostUsd,.apiTokens,.rank { background:var(--accent); }
.subscriptionTokens { background:repeating-linear-gradient(45deg,var(--strong) 0 3px,var(--panel) 3px 4px); }
.otherTokens { background:var(--muted-2); }
i { display:inline-block; width:12px; height:12px; margin-right:4px; }
input { flex:1; min-width:120px; accent-color:var(--accent); }
.line select { width:auto; max-width:100%; }
.readout { padding-bottom:12px; border-bottom:1px solid var(--border-2); }
.readout input { width:auto; }
.rank { height:4px; margin-top:4px; }
table { width:100%; border-collapse:collapse; }
caption,th:first-child { text-align:left; overflow-wrap:anywhere; }
caption { font-weight:600; padding-bottom:8px; }
th,td { text-align:right; padding:8px 4px; border-bottom:1px solid var(--border-2); }
.scroll { overflow:auto; }
.scroll th { white-space:nowrap; }
.muted { margin:0; font-size:12px; }
:focus-visible { outline:2px solid var(--accent); }
@media(max-width:700px) {
  .charts { grid-template-columns:1fr; }
  .scroll:not(.compact) thead { position:absolute; clip-path:inset(50%); width:1px; overflow:hidden; }
  .scroll:not(.compact) tr { display:grid; }
  .scroll:not(.compact) td { display:flex; justify-content:space-between; }
  .scroll:not(.compact) td::before { content:attr(data-label); color:var(--muted-2); }
  .compact :is(td,th):nth-child(n+3):nth-child(-n+5) { display:none; }
  .scroll th { color:var(--accent); }
  button,select,input { min-height:44px; }
}
</style>
