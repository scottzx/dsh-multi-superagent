/**
 * Render-only half of the public office export (bundled and run by `export-office-public.mjs`).
 * Feeds the real `OfficeScene` a hand-written, fully generic demo model (no real tickets, paths, sessions or projects).
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { OfficeScene, type OfficeSceneLabels, computeOfficeLayout,
  type OfficeAssistant,
  type OfficeModel,
  type OfficeProjectZone,
  type OfficeTempDesk,
} from '../src/client/office/index.ts'

const assistant = (id: string, name: string, state: OfficeAssistant['state']): OfficeAssistant => ({ id, name, kind: 'child', state })

const zone = (z: Omit<OfficeProjectZone, 'cwdBasename' | 'completedCount'> & { completedCount?: number }): OfficeProjectZone =>
  ({ cwdBasename: '', completedCount: 0, ...z })

const projectZones: OfficeProjectZone[] = [
  zone({ id: 'zone-product', name: '产品研发', pmState: 'working', assistants: [assistant('a1', '助理 1', 'working'), assistant('a2', '助理 2', 'idle')], activeCount: 3, attentionCount: 0, heat: 3 }),
  zone({ id: 'zone-content', name: '内容运营', pmState: 'chat', assistants: [assistant('a3', '助理 3', 'chat')], activeCount: 2, attentionCount: 0, heat: 2 }),
  zone({ id: 'zone-service', name: '客户服务', pmState: 'attention', assistants: [assistant('a4', '助理 4', 'attention')], activeCount: 2, attentionCount: 2, heat: 2 }),
  zone({ id: 'zone-data', name: '数据分析', pmState: 'done', assistants: [assistant('a5', '助理 5', 'done')], activeCount: 0, attentionCount: 0, heat: 1, completedCount: 5 }),
  zone({ id: 'zone-growth', name: '市场增长', pmState: 'idle', assistants: [], activeCount: 0, attentionCount: 0, heat: 0 }),
  zone({ id: 'zone-ops', name: '运营支持', pmState: 'working', assistants: [assistant('a6', '助理 6', 'idle')], activeCount: 1, attentionCount: 0, heat: 1 }),
]

const desk = (n: number, state: OfficeTempDesk['state'], executor: OfficeTempDesk['executor'], ownerZoneId?: string, pendingCount?: number): OfficeTempDesk =>
  ({ id: `desk-${n}`, title: `执行器 ${n}`, executor, stage: state, state, ownerZoneId, pendingCount })

const tempPool: OfficeTempDesk[] = [
  desk(1, 'working', 'dsh', 'zone-data'),
  desk(2, 'working', 'a2a', 'zone-data'),
  desk(3, 'working', 'dsh', 'zone-growth'),
  desk(4, 'attention', 'a2a', 'zone-ops', 1),
  desk(5, 'working', 'dsh', 'zone-ops'),
  desk(6, 'queued', 'a2a', 'zone-ops'),
  desk(7, 'working', 'a2a', 'zone-data'),
  desk(8, 'attention', 'dsh', 'zone-service', 2),
  desk(9, 'queued', 'dsh', 'zone-growth'),
  desk(10, 'queued', 'a2a', 'zone-growth'),
]

const dispatch = (to: string, active: boolean, attention = false) => ({ id: `link-${to}`, from: 'alice' as const, to, kind: 'dispatch' as const, active, attention })

export const demoModel: OfficeModel = {
  commandDeck: {
    bob: { id: 'bob', name: 'Bob', state: 'working', activeCount: 2, attentionCount: 0 },
    alice: { id: 'alice', name: 'Alice', state: 'chat', activeCount: 4, attentionCount: 0 },
    sources: [{ id: 'feishu', state: 'ok' }, { id: 'github', state: 'ok' }],
    links: [
      { id: 'link-collab', from: 'bob', to: 'alice', kind: 'collab', active: true, attention: false },
      dispatch('zone-product', true),
      dispatch('zone-content', true),
      dispatch('zone-service', true, true),
      dispatch('zone-data', false),
      dispatch('zone-growth', false),
      dispatch('zone-ops', true),
    ],
    paused: false,
  },
  projectZones,
  tempPool,
  overflowCount: 0,
  lounge: { idleCount: 3, runnerActive: true, standbyNames: [] },
  metrics: { activeDesks: 7, projectCount: projectZones.length, attentionCount: 2, completedCount: 5, attentionItems: [] },
}

export const demoLabels: OfficeSceneLabels = {
  canvasAriaLabel: '猫维斯虚拟办公室',
  commandDeckTitle: '指挥中枢',
  tempPoolTitle: '临时工位',
  tempPoolStandby: '临时工位待命中',
  zonesEmpty: '暂无项目区',
  sourceFeishuScreen: '飞书入口',
  sourceGithubCabinet: 'GitHub 信号',
  bobBadgeName: '组织建设者',
  aliceBadgeName: '业务总管',
  loungeTitle: '猫薄荷休息区',
  loungeJogging: count => `${count} 只猫待命中`,
  loungeAllHands: '全员在岗',
  loungeCatTree: '猫爬架',
  bobLabel: 'Bob，组织建设者',
  aliceLabel: 'Alice，业务总管',
  loungeAria: '猫薄荷休息区',
  zoneAria: z => `${z.name}项目区`,
  deskAria: d => `${d.title}工位`,
  overflowMore: count => `+${count} 更多`,
}

/** Raw (not yet theme-resolved) SVG markup plus the layout size used for the viewBox. */
export function renderRaw(): { svg: string; width: number; height: number } {
  const layout = computeOfficeLayout(demoModel)
  const svg = renderToStaticMarkup(
    <OfficeScene model={demoModel} onSelect={() => {}} filter="all" zoom={1} reducedMotion={true} labels={demoLabels} />,
  )
  return { svg, width: layout.width, height: layout.height }
}
