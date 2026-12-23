/** Reusable static Q-style superagent avatar renderer and 20-avatar picker modal. */
import { useState } from 'react'
import { AVATAR_PACK_ITEMS, avatarImageUrl, type AvatarId, type AvatarSize } from '../core/avatars.ts'
import { notifyWorkspaceChanged } from './a2a-live.ts'
import { Button, Modal } from './controls.tsx'
import { KittenSquareAvatar, type KittenAvatarPresence, type KittenAvatarRole } from './office/index.ts'
import { usePanel } from './provider.tsx'

export interface SuperagentAvatarProps {
  avatarId?: string
  name: string
  defaultRole?: KittenAvatarRole
  size?: number
  imageSize?: AvatarSize
  presence?: KittenAvatarPresence
  showCornerDot?: boolean
  className?: string
}

function pickAvatarBucket(size: number): AvatarSize {
  if (size <= 24) return '24px'
  if (size <= 64) return '64px'
  return '128px'
}

/**
 * Renders a superagent's selected static Q-style PNG avatar when `avatarId` is valid,
 * or falls back cleanly to the default `KittenSquareAvatar`.
 */
export function SuperagentAvatar({
  avatarId,
  name,
  defaultRole = 'pm',
  size = 44,
  imageSize,
  presence = 'idle',
  showCornerDot = false,
  className,
}: SuperagentAvatarProps) {
  const bucket = imageSize ?? pickAvatarBucket(size)
  const src = avatarImageUrl(avatarId, bucket)
  if (!src) {
    return (
      <KittenSquareAvatar
        role={defaultRole}
        size={size}
        presence={presence}
        showCornerDot={showCornerDot}
        label={name}
        className={className}
      />
    )
  }
  const wrapClass = className ? `dt-avatar-static ${className}` : 'dt-avatar-static'
  return (
    <span
      className={wrapClass}
      data-superagent-avatar={avatarId}
      style={{ width: size, height: size }}
    >
      <img
        className="dt-avatar-img"
        src={src}
        alt={name}
        width={size}
        height={size}
        draggable={false}
      />
    </span>
  )
}

export interface AvatarPickerModalProps {
  open: boolean
  superagentId: string
  name: string
  currentAvatarId?: string
  onClose: () => void
  onSaved: (nextAvatarId: string | null) => Promise<void> | void
}

/** Modal displaying all 20 static Q-style avatars with instant persistence and default reset. */
export function AvatarPickerModal({
  open,
  superagentId,
  name,
  currentAvatarId,
  onClose,
  onSaved,
}: AvatarPickerModalProps) {
  const { t, call, notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const select = async (nextId: AvatarId | null) => {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await call('PUT superagents/:id/avatar', {
        id: superagentId,
        body: { avatarId: nextId },
      })
      notify(res.avatarId ? t('avatarSaved', { name }) : t('avatarResetSaved', { name }))
      notifyWorkspaceChanged()
      await onSaved(res.avatarId)
      onClose()
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure)
      setError(t('avatarSaveFailed', { error: message }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title={t('avatarPickerTitle')}
      description={t('avatarPickerDescription', { name })}
      closeLabel={t('close')}
      className="dt-avatar-modal"
      footer={<>
        <Button
          variant="ghost"
          disabled={busy || !currentAvatarId}
          data-testid="dt-avatar-reset"
          onClick={() => { void select(null) }}
        >
          {t('avatarResetDefault')}
        </Button>
        <Button variant="outline" disabled={busy} onClick={onClose}>
          {t('cancel')}
        </Button>
      </>}
    >
      {error && <p className="dt-error dt-avatar-error" role="alert">{error}</p>}
      {busy && <p className="dt-hint dt-avatar-saving" role="status">{t('avatarSaving')}</p>}
      <div className="dt-avatar-grid" role="listbox" aria-label={t('avatarPickerTitle')} data-testid="dt-avatar-grid">
        {AVATAR_PACK_ITEMS.map(item => {
          const selected = currentAvatarId === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={selected}
              className="dt-avatar-option"
              data-avatar-id={item.id}
              data-selected={selected ? 'true' : undefined}
              disabled={busy}
              title={`${item.name} · ${item.recommendedRole}`}
              onClick={() => { void select(item.id) }}
            >
              <span className="dt-avatar-option-thumb">
                <img
                  className="dt-avatar-option-img"
                  src={avatarImageUrl(item.id, '64px')}
                  alt={item.name}
                  width={52}
                  height={52}
                  loading="lazy"
                  draggable={false}
                />
              </span>
              <span className="dt-avatar-option-name">{item.name}</span>
              <span className="dt-avatar-option-role">{item.recommendedRole}</span>
            </button>
          )
        })}
      </div>
    </Modal>
  )
}
