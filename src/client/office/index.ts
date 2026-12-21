/**
 * Command Office module — public entry.
 *
 * Everything outside this directory must import the Office feature through this barrel,
 * never via a deep path. The module owns its pure projection (`office-model`), its SVG scene
 * and actors, its copy slice, and the adapter contract. Host wiring lives in
 * `src/client/office-panel-host.tsx`, which injects an `OfficeAdapter` through this barrel.
 */
export { OfficePage } from './office-page.tsx'

export { OfficeAdapterProvider, useOfficeAdapter, type OfficeAdapter } from './adapter.tsx'

export { officeText } from './office-locales.ts'

export { OfficeScene, type OfficeSceneLabels, type OfficeSceneProps, type OfficeSelection } from './office-scene.tsx'
export {
  KittenActor, KittenPreview, KittenSquareAvatar,
  type KittenActorProps, type KittenPreviewProps, type KittenSquareAvatarProps,
  type KittenRole, type KittenState, type KittenAvatarRole, type KittenAvatarPresence, type KittenFolderState,
} from './office-kittens.tsx'

export {
  buildOfficeModel, computeOfficeLayout, isoPoint, isoBoxTop, isoBoxLeft, isoBoxRight, MAX_TEMP_DESKS,
  type AgentActivityState, type ZonePmState, type TempDeskState, type OfficeFilter, type SourceHealthState,
  type OfficeLounge, type OfficeSourceNode, type OfficeCommandMember, type OfficeCommandLink,
  type OfficeCommandDeck, type OfficeAssistant, type OfficeProjectZone, type OfficeTempDesk,
  type OfficeAttentionItem, type OfficeMetrics, type OfficeModel, type OfficeModelInput,
  type Point2D, type PlacedAnchor, type OfficeLayout,
} from './office-model.ts'
