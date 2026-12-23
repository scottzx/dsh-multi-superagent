/** Catalog and URL helpers for the built-in 20 static Q-style superagent avatars. */

export const AVATAR_SIZES = ['24px', '64px', '128px'] as const
export type AvatarSize = typeof AVATAR_SIZES[number]

export interface AvatarPackItem {
  readonly id: AvatarId
  readonly name: string
  readonly filename: string
  readonly recommendedRole: string
}

export const AVATAR_PACK_ITEMS = [
  { id: '01', name: '黑猫 · 墨绿圆框眼镜', filename: '01_black_cat_glasses.png', recommendedRole: '架构主控 / 技术 PM' },
  { id: '02', name: '橘猫 · 眯眼浅笑', filename: '02_ginger_cat_smile.png', recommendedRole: '产品 / 运营' },
  { id: '03', name: '三花猫 · 亮眼机灵', filename: '03_calico_cat_bright.png', recommendedRole: '设计 / 前端' },
  { id: '04', name: '银渐层 · 软萌笑眼', filename: '04_silver_cat_soft.png', recommendedRole: '研究 / 测试 / 文档' },
  { id: '05', name: '暹罗猫 · 墨绿耳机', filename: '05_siamese_headphones.png', recommendedRole: '后端 / 语音 / 值守' },
  { id: '06', name: '狸花猫 · 挑眉酷笑', filename: '06_tabby_smirk.png', recommendedRole: '代码审查 / QA' },
  { id: '07', name: '奶牛猫 · 星星眼眨眼', filename: '07_tuxedo_wink.png', recommendedRole: '全栈 / 创意 / 群聊' },
  { id: '08', name: '蓝英短 · 墨绿贝雷帽', filename: '08_british_blue_beret.png', recommendedRole: '设计 / 主策划' },
  { id: '09', name: '黑猫 · 墨绿护目镜', filename: '09_black_cat_goggles.png', recommendedRole: '通用 / 探索 / 工具' },
  { id: '10', name: '奶油折耳猫', filename: '10_scottish_fold_peach.png', recommendedRole: '通用 / 陪跑 / 助手' },
  { id: '11', name: '橘白花猫 · 翡翠皇冠', filename: '11_orange_crown_cat.png', recommendedRole: '主控 / 里程碑 / 协调' },
  { id: '12', name: '布偶猫 · 蓝眼', filename: '12_ragdoll_blue_eyes.png', recommendedRole: '通用 / 文案 / 客服' },
  { id: '13', name: '赤柴犬 · 开心笑眼', filename: '13_shiba_smile.png', recommendedRole: '通用 / 积极 / 协作' },
  { id: '14', name: '卡皮巴拉 · 头顶小橘子', filename: '14_capybara_orange.png', recommendedRole: '通用 / 稳定 / 长任务' },
  { id: '15', name: '红狐狸', filename: '15_red_fox.png', recommendedRole: '通用 / 检索 / 洞察' },
  { id: '16', name: '小熊猫', filename: '16_red_panda.png', recommendedRole: '通用 / 轻量 / 助手' },
  { id: '17', name: '企鹅', filename: '17_penguin.png', recommendedRole: '通用 / 系统 / 运维' },
  { id: '18', name: '猫头鹰 · 墨绿圆镜', filename: '18_owl_glasses.png', recommendedRole: '通用 / 分析 / 夜间值守' },
  { id: '19', name: '考拉', filename: '19_koala.png', recommendedRole: '通用 / 低噪 / 后台' },
  { id: '20', name: '小青蛙', filename: '20_frog.png', recommendedRole: '通用 / 敏捷 / 小工具' },
] as const

export type AvatarId = typeof AVATAR_PACK_ITEMS[number]['id']

const BY_ID: ReadonlyMap<string, AvatarPackItem> = new Map(AVATAR_PACK_ITEMS.map(item => [item.id, item]))
const BY_FILENAME: ReadonlyMap<string, AvatarPackItem> = new Map(AVATAR_PACK_ITEMS.map(item => [item.filename, item]))
const SIZE_SET: ReadonlySet<string> = new Set(AVATAR_SIZES)

/** Whether `id` is a valid avatar identifier (`'01'`..`'20'`). */
export function isValidAvatarId(id: unknown): id is AvatarId {
  return typeof id === 'string' && BY_ID.has(id)
}

/** Whether `size` is one of the served PNG resolution buckets (`'24px' | '64px' | '128px'`). */
export function isValidAvatarSize(size: unknown): size is AvatarSize {
  return typeof size === 'string' && SIZE_SET.has(size)
}

/** Look up an avatar catalog entry by its two-digit id (`'01'`..`'20'`). */
export function avatarEntry(id: string | undefined): AvatarPackItem | undefined {
  return id ? BY_ID.get(id) : undefined
}

/** Look up an avatar catalog entry by its exact PNG filename (used by the static HTTP route). */
export function avatarEntryByFilename(filename: string | undefined): AvatarPackItem | undefined {
  return filename ? BY_FILENAME.get(filename) : undefined
}

/** Build the static management API image URL for a valid avatar id and resolution bucket. */
export function avatarImageUrl(id: string | undefined, size: AvatarSize = '64px'): string | undefined {
  const entry = avatarEntry(id)
  if (!entry) return undefined
  return `/orchestrator/api/avatars/${size}/${entry.filename}`
}
