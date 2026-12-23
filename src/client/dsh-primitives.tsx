/**
 * Thin runtime adapter over DSH 0.3's public `@deepseek-ai/dsh-client-ui-primitives/client` package.
 *
 * Inside DSH's browser loader (`window.__ModuleLoader__`), `dsh-client-ui-primitives` is already loaded immediately and
 * resolved externally with zero bundle bloat. In unit tests (Node/jsdom) where the host module loader is absent, every
 * helper degrades cleanly to local lightweight equivalents so tests run unchanged.
 */
import { useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ComponentType, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Button, Icon, Tag, type IconName, type TagTone } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { readableMarkers } from './text.ts'
import { MarkdownLite } from './widgets.tsx'

export type DshStateDotState = 'ongoing' | 'done' | 'error' | 'waiting' | 'paused' | 'idle'

interface DshMarkdownLabels {
  code: {
    copyLabel: string
    copiedLabel: string
    toolbarLabels: {
      codeLabel: string
      wrapLabel: string
      unwrapLabel: string
    }
  }
  footnotes: string
}

interface DshPrimitivesModule {
  MarkdownText?: ComponentType<{
    text: string
    streaming?: boolean
    labels: DshMarkdownLabels
    variant?: 'body' | 'compact'
    omitHtml?: boolean
    textInteractionSource?: boolean
  }>
  MarkdownDelegateProvider?: ComponentType<{
    children: ReactNode
    openExternalLink?: (url: string) => void
    openFile?: (path: string, line?: number) => void
  }>
  UserMessageBubble?: ComponentType<HTMLAttributes<HTMLDivElement>>
  UserTextRun?: ComponentType<{
    text: string
  }>
  StateDot?: ComponentType<{
    state: DshStateDotState
    size?: number
    className?: string
    appearance?: string
  }>
  TextShimmer?: ComponentType<{
    children: ReactNode
    active?: boolean
    className?: string
  }>
  DisclosureRow?: ComponentType<{
    title: ReactNode
    icon?: ReactNode
    previewChevron?: boolean
    open?: boolean
    expandable?: boolean
    onToggle?: (open: boolean) => void
    running?: boolean
    expandOnRowClick?: boolean
    headerAccessory?: ReactNode
    children?: ReactNode
    className?: string
  }>
  ReferenceChip?: ComponentType<{
    appearance: 'session' | 'file' | 'folder' | 'skill' | 'command'
    label: string
    title?: string
    onActivate?: () => void
  }>
  MenuSurface?: ComponentType<{
    compact?: boolean
    className?: string
    children?: ReactNode
  } & HTMLAttributes<HTMLDivElement>>
  MenuItemButton?: ComponentType<{
    onSelect?: () => void
    className?: string
    children?: ReactNode
    selected?: boolean
    disabled?: boolean
  } & Record<string, unknown>>
  Button?: ComponentType<{
    variant?: string
    size?: string
    icon?: ReactNode
    className?: string
    children?: ReactNode
  } & ButtonHTMLAttributes<HTMLButtonElement>>
  Tag?: ComponentType<{
    tone?: string
    className?: string
    children?: ReactNode
  }>
  IconSendOutlineRegular?: ComponentType<{
    size?: number
    className?: string
  }>
  IconChevronRightOutlineRegular?: ComponentType<{
    size?: number
    className?: string
  }>
  IconChevronDownOutlineRegular?: ComponentType<{
    size?: number
    className?: string
  }>
  IconChevronLeftOutlineRegular?: ComponentType<{
    size?: number
    className?: string
  }>
  observeComposition?: (doc: Document) => {
    guards: (event: KeyboardEvent) => boolean
    dispose: () => void
  }
}

let cachedModule: DshPrimitivesModule | null | undefined

/** Resolve `@deepseek-ai/dsh-client-ui-primitives/client` once when DSH's CJS loader provides it. */
export function dshPrimitives(): DshPrimitivesModule | undefined {
  if (cachedModule !== undefined) return cachedModule ?? undefined
  try {
    // Kept as a direct external require so `tsdown` preserves it for DSH's `__ModuleLoader__`.
    if (typeof require === 'function') {
      const loaded = require('@deepseek-ai/dsh-client-ui-primitives/client') as DshPrimitivesModule | undefined
      cachedModule = loaded && typeof loaded === 'object' ? loaded : null
      return cachedModule ?? undefined
    }
  } catch {
    // Absent in Node/jsdom tests or older host shells: fall back to local equivalents.
  }
  cachedModule = null
  return undefined
}

/** Override the resolved DSH primitives module in tests (pass `undefined` to reset auto-detection). */
export function setDshPrimitivesForTest(mod: DshPrimitivesModule | null | undefined): void {
  cachedModule = mod
}

function buildMarkdownLabels(lang: string): DshMarkdownLabels {
  const zh = lang.startsWith('zh')
  return {
    code: {
      copyLabel: zh ? '复制' : 'Copy',
      copiedLabel: zh ? '已复制' : 'Copied',
      toolbarLabels: {
        codeLabel: zh ? '代码' : 'Code',
        wrapLabel: zh ? '自动换行' : 'Wrap',
        unwrapLabel: zh ? '取消换行' : 'Unwrap',
      },
    },
    footnotes: zh ? '脚注' : 'Footnotes',
  }
}

/**
 * Renders untrusted room Markdown using DSH's official `MarkdownText` + `MarkdownDelegateProvider` (supporting GFM
 * tables, syntax-highlighted code blocks, TeX math, and angle-bracket file links). Falls back to `MarkdownLite` in tests.
 */
export function DshMarkdown({ text, variant = 'body', textInteractionSource }: {
  text: string
  variant?: 'body' | 'compact'
  textInteractionSource?: boolean
}) {
  const { t, notify } = usePanel()
  const prim = dshPrimitives()
  const normalized = readableMarkers(t, text)
  const lang = t('lang')
  const labels = useMemo(() => buildMarkdownLabels(lang), [lang])

  if (prim?.MarkdownText && prim.MarkdownDelegateProvider) {
    const MarkdownText = prim.MarkdownText
    const MarkdownDelegateProvider = prim.MarkdownDelegateProvider
    const openExternalLink = (url: string) => {
      try {
        const parsed = new URL(url)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          window.open(parsed.toString(), '_blank', 'noopener,noreferrer')
        }
      } catch {
        // Ignore malformed links.
      }
    }
    const openFile = (filePath: string) => {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
      if (clipboard?.writeText) {
        void clipboard.writeText(filePath).then(
          () => notify(lang.startsWith('zh') ? `已复制路径：${filePath}` : `Copied path: ${filePath}`),
          () => notify(filePath),
        )
        return
      }
      notify(filePath)
    }
    return <MarkdownDelegateProvider openExternalLink={openExternalLink} openFile={openFile}>
      <MarkdownText text={normalized} labels={labels} variant={variant} omitHtml
        {...(textInteractionSource !== undefined ? { textInteractionSource } : {})} />
    </MarkdownDelegateProvider>
  }

  return <MarkdownLite text={text} />
}

/**
 * Renders the person's message bubble using DSH's `UserMessageBubble` when available.
 * Avoids overriding DSH's native `--dsw-specific-bubble` background or `--dsw-radius-xl` radius;
 * applies `.dt-gc-bubble-fallback` only when `UserMessageBubble` is absent (e.g. Node/jsdom tests).
 */
export function DshUserBubble({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  const Bubble = dshPrimitives()?.UserMessageBubble
  if (Bubble) return <Bubble {...rest} className={className ? `dt-gc-dsh-bubble ${className}` : 'dt-gc-dsh-bubble'}>{children}</Bubble>
  return <div {...rest} className={className ? `dt-gc-bubble-fallback ${className}` : 'dt-gc-bubble-fallback'}>{children}</div>
}

/** Renders plain user message text via DSH's `UserTextRun` when available (never markdown `<pre>` blocks). */
export function DshUserText({ text }: { text: string }) {
  const { t } = usePanel()
  const normalized = readableMarkers(t, text)
  const UserTextRun = dshPrimitives()?.UserTextRun
  if (UserTextRun) return <UserTextRun text={normalized} />
  return <span className="dt-gc-user-plain">{normalized}</span>
}

/** Renders DSH's native `StateDot` status indicator when available, falling back to `.dt-dr-spinner` for `ongoing`. */
export function DshStateDot({ state, size = 14, className, appearance }: {
  state: DshStateDotState
  size?: number
  className?: string
  appearance?: string
}) {
  const StateDot = dshPrimitives()?.StateDot
  if (StateDot) return <StateDot state={state} size={size} className={className} appearance={appearance} />
  if (state === 'ongoing') {
    return <span className={className ? `dt-dr-spinner ${className}` : 'dt-dr-spinner'} aria-hidden="true" />
  }
  return <span className={className ? `dt-dr-state-dot dt-dr-state-dot-${state} ${className}` : `dt-dr-state-dot dt-dr-state-dot-${state}`} aria-hidden="true" />
}

/** Renders DSH's native `TextShimmer` for active status labels when available. */
export function DshTextShimmer({ children, active = true, className }: {
  children: ReactNode
  active?: boolean
  className?: string
}) {
  const TextShimmer = dshPrimitives()?.TextShimmer
  if (TextShimmer) return <TextShimmer active={active} className={className}>{children}</TextShimmer>
  return <span className={className}>{children}</span>
}

export interface DshDisclosureRowProps {
  title: ReactNode
  icon?: ReactNode
  previewChevron?: boolean
  open?: boolean
  expandable?: boolean
  onToggle?: (open: boolean) => void
  running?: boolean
  expandOnRowClick?: boolean
  headerAccessory?: ReactNode
  children?: ReactNode
  className?: string
}

/**
 * Renders DSH's native `DisclosureRow` when available, degrading to an accessible button toggle in tests.
 * Supports both controlled (`open` + `onToggle`) and uncontrolled usage.
 */
export function DshDisclosureRow({
  title,
  icon,
  previewChevron,
  open,
  expandable = true,
  onToggle,
  running,
  expandOnRowClick = true,
  headerAccessory,
  children,
  className,
}: DshDisclosureRowProps) {
  const [internalOpen, setInternalOpen] = useState(false)
  const controlled = open !== undefined
  const isOpen = controlled ? open : internalOpen
  const handleToggle = (next: boolean) => {
    if (!controlled) setInternalOpen(next)
    onToggle?.(next)
  }

  const DisclosureRow = dshPrimitives()?.DisclosureRow
  if (DisclosureRow) {
    return <DisclosureRow
      title={title}
      icon={icon}
      previewChevron={previewChevron}
      open={isOpen}
      expandable={expandable}
      onToggle={handleToggle}
      running={running}
      expandOnRowClick={expandOnRowClick}
      headerAccessory={headerAccessory}
      className={className}
    >
      {children}
    </DisclosureRow>
  }

  return <div className={className ? `dt-gc-disclosure ${className}` : 'dt-gc-disclosure'} data-open={isOpen ? 'true' : 'false'}>
    <button
      type="button"
      className="dt-gc-disclosure-trigger"
      aria-expanded={isOpen}
      disabled={!expandable}
      onClick={() => { if (expandable) handleToggle(!isOpen) }}
    >
      <span className="dt-gc-disclosure-caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
      <span className="dt-gc-disclosure-title">{title}</span>
      {headerAccessory && <span className="dt-gc-disclosure-accessory">{headerAccessory}</span>}
    </button>
    {isOpen && <div className="dt-gc-disclosure-body">{children}</div>}
  </div>
}

/** Renders a session mention chip using DSH's `ReferenceChip` when available. */
export function DshMentionChip({ label, title, onRemove }: { label: string; title?: string; onRemove?: () => void }) {
  const Chip = dshPrimitives()?.ReferenceChip
  if (Chip) {
    return <span className="dt-gc-ref-wrap">
      <Chip appearance="session" label={label} title={title} />
      {onRemove && <button type="button" className="dt-gc-at-x" aria-label={`remove @${label}`} onClick={onRemove}>×</button>}
    </span>
  }
  return <span className="dt-gc-at-chip" title={title}>@{label}
    {onRemove && <button type="button" className="dt-gc-at-x" aria-label={`remove @${label}`} onClick={onRemove}>×</button>}
  </span>
}

/**
 * Renders DSH 3.0's native `MenuSurface` (with frosted glass backdrop & elevation) when available.
 * Applies `.dt-gc-menu-fallback` only when `MenuSurface` is absent so CSS never fights native surface tokens.
 */
export function DshMenuSurface({ compact = true, className, children, ...rest }: {
  compact?: boolean
} & HTMLAttributes<HTMLDivElement>) {
  const MenuSurface = dshPrimitives()?.MenuSurface
  if (MenuSurface) {
    return <MenuSurface compact={compact} {...rest} className={className ? `dt-gc-dsh-menu ${className}` : 'dt-gc-dsh-menu'}>
      {children}
    </MenuSurface>
  }
  return <div {...rest} className={className ? `dt-gc-menu-fallback ${className}` : 'dt-gc-menu-fallback'}>
    {children}
  </div>
}

export type DshIconName = 'send' | 'chevron-down' | 'chevron-right' | 'chevron-left'

const DSH_ICON_FALLBACK: Record<DshIconName, IconName> = {
  send: 'arrow-up',
  'chevron-down': 'chevron-down',
  'chevron-right': 'chevron-right',
  'chevron-left': 'chevron-left',
}

/** Renders DSH 3.0 outline icons when available, falling back to local SVG `<Icon>` in tests. */
export function DshIcon({ name, size = 16, className }: {
  name: DshIconName
  size?: number
  className?: string
}) {
  const prim = dshPrimitives()
  const NativeIcon = name === 'send'
    ? prim?.IconSendOutlineRegular
    : name === 'chevron-down'
      ? prim?.IconChevronDownOutlineRegular
      : name === 'chevron-right'
        ? prim?.IconChevronRightOutlineRegular
        : prim?.IconChevronLeftOutlineRegular
  if (NativeIcon) return <NativeIcon size={size} className={className} />
  return <Icon name={DSH_ICON_FALLBACK[name]} size={size} />
}

export type DshButtonProps = {
  variant?: 'primary' | 'ghost' | 'outline'
  size?: 'md' | 'sm'
  icon?: ReactNode
  className?: string
} & ButtonHTMLAttributes<HTMLButtonElement>

/** Wraps DSH 3.0's native `Button` when available, falling back to local `<Button>` in tests. */
export function DshButton({ variant = 'ghost', size = 'md', icon, className, children, type = 'button', ...rest }: DshButtonProps) {
  const NativeButton = dshPrimitives()?.Button
  if (NativeButton) {
    return <NativeButton type={type} variant={variant} size={size} icon={icon} className={className} {...rest}>
      {children}
    </NativeButton>
  }
  return <Button type={type} variant={variant} size={size} icon={icon} className={className} {...rest}>{children}</Button>
}

/** Wraps DSH 3.0's native `Tag` when available, falling back to local `<Tag>` in tests. */
export function DshTag({ tone = 'outline', title, className, children }: {
  tone?: TagTone
  title?: string
  className?: string
  children: ReactNode
}) {
  const NativeTag = dshPrimitives()?.Tag
  if (NativeTag) return <NativeTag tone={tone} className={className}>{children}</NativeTag>
  return <Tag tone={tone} title={title}>{children}</Tag>
}

/** Renders DSH 3.0's native circular 34×34 floating scroll-to-bottom icon button (`toBottomSlot` + `toBottom`). */
export function DshScrollToBottomButton({ onClick, label }: { onClick: () => void; label: string }) {
  return <div className="dt-gc-to-bottom-slot">
    <button type="button" className="dt-gc-to-bottom" aria-label={label} title={label} onClick={onClick}>
      <DshIcon name="chevron-down" size={16} />
    </button>
  </div>
}

/**
 * IME composition guard backed by DSH's `observeComposition(document)` when available.
 * Prevents pressing Enter to confirm Chinese/Japanese IME candidates from accidentally submitting a message.
 */
export function useDshCompositionGuard(): (event: ReactKeyboardEvent<HTMLElement>) => boolean {
  const observerRef = useRef<{ guards: (event: KeyboardEvent) => boolean; dispose: () => void }>()
  useEffect(() => {
    const observe = dshPrimitives()?.observeComposition
    if (!observe || typeof document === 'undefined') return undefined
    const instance = observe(document)
    observerRef.current = instance
    return () => {
      instance.dispose()
      observerRef.current = undefined
    }
  }, [])
  return (event: ReactKeyboardEvent<HTMLElement>) => {
    if (observerRef.current?.guards(event.nativeEvent)) return true
    return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
  }
}
