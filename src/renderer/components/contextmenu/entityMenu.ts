import {
  Crosshair,
  Download,
  ExternalLink,
  Eye,
  Hash,
  Merge,
  Palette,
  Pencil,
  RefreshCcw,
  Search,
  SquareMinus,
  SquarePlus,
  Star,
  StickyNote,
  Tag as TagIcon,
  ToggleLeft,
  ToggleRight,
  Trash2,
  CopyPlus,
  Clipboard,
  X,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Crosshair as Target,
  FileText,
  Folder,
  ShieldCheck,
  Archive,
  Pin,
  Columns2,
  Activity,
  Camera,
  Image as ImageIcon,
  Link as LinkIcon,
  TextSelect,
  UserRound
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { accelerator } from '@renderer/lib/accelerator'
import { ExportIcon } from '@renderer/components/export/exportIcon'
import { WAYBACK_LINK_DISCLOSURE_HINT } from '@renderer/components/captures/waybackLinkModel'

/**
 * The per-kind context-menu registry (#701).
 *
 * One place decides what a right-click on each entity offers, so thirteen
 * surfaces cannot drift into thirteen different answers. Everything here is a
 * pure function of its target: the surfaces supply the callbacks, this module
 * decides the labels, the order, the separators and which items exist at all.
 *
 * Actions invoke the app's real operations. #1542 adds the approved tag,
 * snapshot and event menus. The Evidence Package a Tag or a Selector exports is
 * the selection export over its Captures; a Capture gets no export of its own,
 * by ruling W17 on #830.
 */

export interface MenuAction {
  id: string
  label: string
  icon: LucideIcon
  /** Shown right-aligned. Only ever a route that exists; never a promise. */
  shortcut?: string
  danger?: boolean
  separatorBefore?: boolean
  disabled?: boolean
  /** A sentence the item shows on hover, such as what running it discloses. */
  hint?: string
  /**
   * The action moves focus somewhere of its own, such as an inline editor. It
   * runs after the menu has closed, and focus is not handed back to the row.
   */
  takesFocus?: boolean
  run: () => void
}

export interface MenuSubmenu {
  id: string
  label: string
  icon: LucideIcon
  separatorBefore?: boolean
  /** Rendered in place of the items when there are none. */
  emptyLabel: string
  items: MenuAction[]
  /** Replace this menu with the destination list instead of opening a side menu. */
  drill?: boolean
}

export type MenuEntry = MenuAction | MenuSubmenu

export function isSubmenu(entry: MenuEntry): entry is MenuSubmenu {
  return 'items' in entry
}

export interface TagOption {
  id: string
  name: string
  color: string | null
}

export interface CaptureMenuActions {
  open: () => void
  toggleSelection: () => void
  clearSelection: () => void
  openSourceUrl: () => void
  copyUrl: () => void
  copyHash: () => void
  addTag: (tagId: string) => void
  quoteIntoNote: () => void
  toggleFavorite: () => void
  duplicate: () => void
  recapture: () => void
  /** Opens the Recapture dialog on `targetIds`. Absent while no Persona exists, so its item is. */
  recaptureWithPersona?: () => void
  remove: () => void
}

export interface CaptureMenuTarget {
  kind: 'capture'
  /** The row that was right-clicked, whatever the selection is. */
  captureId: string
  title: string
  /**
   * Every capture the menu acts on. Ruling R20: the visible multi-selection
   * when the right-clicked row is inside it, that row alone otherwise. The
   * surface decides which; this module only reads the length.
   */
  targetIds: string[]
  /** Whether the right-clicked row is currently in the multi-selection. */
  inSelection: boolean
  isFavorite: boolean
  /**
   * Whether every capture in `targetIds` is already a favourite. The multi
   * target's toggle unfavourites in exactly that case, so the label reads from
   * this rather than from `isFavorite`, which describes one row.
   */
  allFavorite: boolean
  /** Set until the favorites are read; the two fields above mean nothing before that. */
  favoritesUnread?: 'reading' | 'failed'
  /** Tags available to apply, for the "Add tag" submenu. */
  tags: TagOption[]
  /** Set when `tags` is empty because the list was not read, not because there are none. */
  tagsUnread?: 'reading' | 'failed'
  actions: CaptureMenuActions
}

export interface NoteMenuTarget {
  kind: 'note'
  noteId: string
  title: string
  /** Absent on a note written from scratch rather than against a page. */
  sourceUrl: string | null
  actions: {
    edit: () => void
    openSourceUrl: () => void
    remove: () => void
  }
}

export interface SelectorMenuTarget {
  kind: 'selector'
  selectorId: string
  label: string
  enabled: boolean
  /** Undefined when the match counts were not read, which leaves both exports enabled. */
  matchCount: number | undefined
  actions: {
    editPattern: () => void
    toggleEnabled: () => void
    duplicate: () => void
    showMatches: () => void
    copyPattern: () => void
    exportCaptures: () => void
    exportMatches: () => void
    remove: () => void
  }
}

export interface TagMenuTarget {
  kind: 'tag'
  tagId: string
  name: string
  color: string | null
  /** Colours the tag can be set to, paired with the name each is shown under. */
  palette: { value: string; label: string }[]
  actions: {
    filterCaptures: () => void
    duplicate: () => void
    exportCaptures: () => void
    copyMarkdown: () => void
    rename: () => void
    setColor: (color: string) => void
    merge: () => void
    remove: () => void
  }
}

export type SnapshotMenuTarget = {
  kind: 'snapshot'
  label: string
} & (
  | { exportRow: true; actions: { unpin: () => void } }
  | {
      exportRow?: false
      pinned: boolean
      actions: {
        open: () => void
        copyUrl: () => void
        togglePin: () => void
        compare: () => void
      }
    }
)

export interface EventMenuTarget {
  kind: 'event'
  host: string
  hasCapture: boolean
  actions: {
    open: () => void
    copyUrl: () => void
    recapture: () => void
    clear: () => void
  }
}

// --- The Data screen's four kinds (#1151, X38) ------------------------------
//
// Backed items only: every one accelerates a control the screen already has.
// Reveal in folder and Copy absolute path are absent on purpose: the original
// of a stored evidence file is never revealed (the maintainer's ruling on
// #1194). Save a copy is the way to the bytes, and only the copy is revealed.
// Rename, Delete, Re-extract, Run
// selectors, Verify chain from here, Show signature detail and Export are
// absent because the app has no route for them.

export interface ExhibitMenuTarget {
  kind: 'exhibit'
  exhibitId: string
  name: string
  // 'exhibit' or 'derived-file': a Derived File has no viewer of its own, so
  // Open in viewer opens its parent and the label says so.
  entity: 'exhibit' | 'derived-file'
  // Only a Capture has a viewer; an attachment or document opens nowhere yet.
  canOpen: boolean
  // A legacy Capture may record no stored path; there is nothing to copy.
  hasPath: boolean
  // Only an Exhibit with a stored file (`canSaveCopy` in dataTableModel.ts).
  canSaveCopy: boolean
  actions: {
    open: () => void
    copyHash: () => void
    copyPath: () => void
    saveCopy: () => void
    verify: () => void
  }
}

export interface NodeMenuTarget {
  kind: 'node'
  nodeKey: string
  label: string
  hasChildren: boolean
  // Whether any Exhibit sits under this node, for Verify.
  hasExhibits: boolean
  actions: {
    showOnly: () => void
    expandBelow: () => void
    collapseBelow: () => void
    verify: () => void
  }
}

export interface StagedMenuTarget {
  kind: 'staged'
  stagingId: string
  name: string
  actions: {
    commit: () => void
    discard: () => void
    copyHash: () => void
  }
}

/**
 * A right-click on a link, an image or a text selection in a stored page (#1708):
 * the Page tab's guest or a row of the Links tab. Empty strings mean "not hit".
 */
export interface LinkMenuTarget {
  kind: 'link'
  linkUrl: string
  linkText: string
  /** The hit image's alternative text, which Copy link text falls back to (`linkCopyText`). */
  altText: string
  imageUrl: string
  selectionText: string
  /** Whether the Case already holds a Capture of `linkUrl`. */
  hasCapturedCopy: boolean
  /** Whether `linkUrl` is http(s), the only kind Look up in Wayback is offered for. */
  isWebLink: boolean
  /**
   * Why Capture link and Look up in Wayback are unavailable, or null when they are
   * (`captureLinkBlockReason`, the rule the lookup's main-process handler also applies).
   */
  captureBlockedReason: string | null
  actions: {
    copyLinkAddress: () => void
    copyLinkText: () => void
    copyImageAddress: () => void
    copyText: () => void
    openCapturedCopy: () => void
    captureLink: () => void
    lookUpInWayback: () => void
  }
}

export type EntityMenuTarget =
  | LinkMenuTarget
  | CaptureMenuTarget
  | NoteMenuTarget
  | SelectorMenuTarget
  | TagMenuTarget
  | ExhibitMenuTarget
  | NodeMenuTarget
  | StagedMenuTarget
  | SnapshotMenuTarget
  | EventMenuTarget

/** Derived rather than declared, so the two cannot drift as kinds are added. */
export type EntityKind = EntityMenuTarget['kind']

export interface MenuHeader {
  icon: LucideIcon
  title: string
  subtitle: string
  /**
   * The menu's own accessible name. The header is drawn `aria-hidden` because
   * Radix's Label carries no role, so this is the only place the target's
   * identity reaches the accessibility tree.
   */
  ariaLabel: string
}

function captureNoun(n: number): string {
  return n === 1 ? '1 capture' : `${n} captures`
}

/**
 * Capture rows in the captures list.
 *
 * Selection-aware per ruling R20: a right-click inside a multi-selection acts
 * on the whole selection with pluralized labels, a right-click on a row outside
 * it acts on that row alone. The two sets are not the same list with different
 * labels — single-target items (copy this URL, copy this digest, open this
 * page) have no defined meaning over three rows.
 *
 * The multi set follows the selection bar, which is the inline route those
 * items accelerate, without being item-for-item the same list. It omits the
 * bar's Export button for the reason below, and it adds "Remove from
 * selection", whose inline route is Ctrl+click on the row rather than anything
 * the bar offers.
 *
 * Absent from the mock's thirteen, each because the app has no route to
 * accelerate: Rename (captures are not renameable) and Create selector from….
 * Export… is absent for another reason. The selection bar already exports a
 * selection of one, and ruling W17 on #830 dropped a second route to the same
 * package.
 */
export function captureMenuEntries(target: CaptureMenuTarget): MenuEntry[] {
  const { actions, targetIds, inSelection, isFavorite, allFavorite, tags, tagsUnread } = target
  const { favoritesUnread } = target
  const count = targetIds.length
  const favoriteItem = (label: string): MenuAction => ({
    id: 'capture-favorite',
    label: favoritesUnread ? UNREAD_FAVORITES_LABEL[favoritesUnread] : label,
    icon: Star,
    disabled: !!favoritesUnread,
    run: actions.toggleFavorite
  })
  const withPersona: MenuAction[] = actions.recaptureWithPersona
    ? [
        {
          id: 'capture-recapture-persona',
          label: 'Recapture with Persona…',
          icon: UserRound,
          // The dialog takes focus, so the row must not take it back as the menu closes.
          takesFocus: true,
          run: actions.recaptureWithPersona
        }
      ]
    : []

  if (count > 1) {
    const noun = captureNoun(count)
    return [
      {
        id: 'capture-deselect',
        label: 'Remove from selection',
        icon: SquareMinus,
        shortcut: accelerator('click', { macJoin: '-' }),
        run: actions.toggleSelection
      },
      {
        id: 'capture-clear-selection',
        label: 'Clear selection',
        icon: X,
        shortcut: 'Esc',
        run: actions.clearSelection
      },
      tagSubmenu(tags, tagsUnread, actions.addTag, `Add tag to ${noun}`, true),
      favoriteItem(allFavorite ? `Unfavorite ${noun}` : `Favorite ${noun}`),
      {
        id: 'capture-recapture',
        label: `Recapture ${noun}`,
        icon: RefreshCcw,
        run: actions.recapture
      },
      ...withPersona,
      {
        id: 'capture-delete',
        label: `Delete ${noun}…`,
        icon: Trash2,
        danger: true,
        separatorBefore: true,
        run: actions.remove
      }
    ]
  }

  return [
    {
      id: 'capture-open',
      label: 'Open capture',
      icon: Eye,
      shortcut: 'Enter',
      run: actions.open
    },
    {
      id: 'capture-toggle-selection',
      label: inSelection ? 'Remove from selection' : 'Add to selection',
      icon: inSelection ? SquareMinus : SquarePlus,
      shortcut: accelerator('click', { macJoin: '-' }),
      run: actions.toggleSelection
    },
    {
      id: 'capture-open-source',
      label: 'Open source URL',
      icon: ExternalLink,
      separatorBefore: true,
      run: actions.openSourceUrl
    },
    {
      id: 'capture-copy-url',
      label: 'Copy URL',
      icon: Clipboard,
      shortcut: accelerator('C'),
      run: actions.copyUrl
    },
    {
      id: 'capture-copy-hash',
      label: 'Copy SHA-256',
      icon: Hash,
      run: actions.copyHash
    },
    tagSubmenu(tags, tagsUnread, actions.addTag, 'Add tag', true),
    {
      id: 'capture-quote-note',
      label: 'Quote into note',
      icon: StickyNote,
      run: actions.quoteIntoNote
    },
    favoriteItem(isFavorite ? 'Remove from favorites' : 'Add to favorites'),
    {
      id: 'capture-duplicate',
      label: 'Duplicate',
      icon: CopyPlus,
      separatorBefore: true,
      run: actions.duplicate
    },
    {
      id: 'capture-recapture',
      label: 'Recapture',
      icon: RefreshCcw,
      run: actions.recapture
    },
    ...withPersona,
    {
      id: 'capture-delete',
      label: 'Delete capture…',
      icon: Trash2,
      danger: true,
      separatorBefore: true,
      run: actions.remove
    }
  ]
}

// The item names what its click does, which is unknown until the favorites are read (#683). A read
// in progress gets the bare noun, since a menu opened early would otherwise flash a failure.
export const UNREAD_FAVORITES_LABEL = { reading: 'Favorites', failed: 'Favorites not read' }

// Only a list that was read can say there are no tags (#683).
const NO_TAGS_LABEL = {
  read: 'No tags yet — add one on Signals',
  reading: 'Reading tags…',
  failed: 'Failed to load tags — retry on Signals'
}

function tagSubmenu(
  tags: TagOption[],
  unread: CaptureMenuTarget['tagsUnread'],
  addTag: (tagId: string) => void,
  label: string,
  separatorBefore: boolean
): MenuSubmenu {
  return {
    id: 'capture-add-tag',
    label,
    icon: TagIcon,
    separatorBefore,
    emptyLabel: NO_TAGS_LABEL[unread ?? 'read'],
    items: tags.map((tag) => ({
      id: `capture-add-tag-${tag.id}`,
      label: tag.name,
      icon: TagIcon,
      run: () => addTag(tag.id)
    }))
  }
}

/**
 * Note cards on the Notes screen.
 *
 * Three items, and short on purpose. Of the mock's eight, five name
 * capabilities the app does not have anywhere: copy as markdown, copy a wiki
 * link, duplicate a note, pin a note to the case, and per-entity export
 * (#830). Adding any of them here would make the menu the only route to it,
 * which ruling 3 forbids; they arrive with the tickets that build the inline
 * route, and the registry absorbs them then (ruling R13). "Rename" is not
 * separate from Edit — a note's title is a field of the editor this opens.
 */
export function noteMenuEntries(target: NoteMenuTarget): MenuEntry[] {
  const { actions, sourceUrl } = target
  const entries: MenuEntry[] = [
    {
      id: 'note-edit',
      label: 'Edit note',
      icon: Pencil,
      run: actions.edit
    }
  ]
  if (sourceUrl) {
    entries.push({
      id: 'note-open-source',
      label: 'Open source URL',
      icon: ExternalLink,
      run: actions.openSourceUrl
    })
  }
  entries.push({
    id: 'note-delete',
    label: 'Delete note…',
    icon: Trash2,
    danger: true,
    separatorBefore: true,
    run: actions.remove
  })
  return entries
}

/**
 * Selector rows on the Signals screen.
 *
 * Seven of the mock's eight. "Backfill existing captures" is the one left out:
 * the backfill shipped as the detail rail's Rescan button (#829), and the
 * maintainer ruled on 2026-09-23 that it stays there (#1549). Duplicate opens
 * the add row pre-filled rather than writing a copy, because an identical
 * selector is exactly what that row refuses; the ellipsis says so. Copy
 * pattern's keyboard route is the focused row's copy chord. Export… holds two
 * different things (#830): an Evidence Package of the matched Captures, and the
 * selector-match CSV the detail rail also writes, which is not evidence.
 */
export function selectorMenuEntries(target: SelectorMenuTarget): MenuEntry[] {
  const { actions, enabled, matchCount } = target
  return [
    {
      id: 'selector-edit',
      label: 'Edit pattern',
      icon: Pencil,
      shortcut: 'Enter',
      takesFocus: true,
      run: actions.editPattern
    },
    {
      id: 'selector-toggle',
      label: enabled ? 'Stop watching' : 'Start watching',
      icon: enabled ? ToggleRight : ToggleLeft,
      shortcut: 'Space',
      run: actions.toggleEnabled
    },
    {
      id: 'selector-duplicate',
      label: 'Duplicate…',
      icon: CopyPlus,
      takesFocus: true,
      run: actions.duplicate
    },
    {
      id: 'selector-show-matches',
      label: 'Show matches in Captures',
      icon: Search,
      separatorBefore: true,
      run: actions.showMatches
    },
    {
      id: 'selector-copy-pattern',
      label: 'Copy pattern',
      icon: Clipboard,
      shortcut: accelerator('C'),
      run: actions.copyPattern
    },
    {
      id: 'selector-export',
      label: 'Export…',
      icon: ExportIcon,
      drill: true,
      emptyLabel: 'No export destinations',
      // A selector that has matched nothing has no Capture to package and no
      // row to write. The rail's CSV button is disabled on the same condition.
      items: [
        {
          id: 'selector-export-evidence',
          label: 'Evidence Package…',
          icon: ExportIcon,
          disabled: matchCount === 0,
          run: actions.exportCaptures
        },
        {
          id: 'selector-export-csv',
          label: 'Export matches to CSV',
          icon: ExportIcon,
          disabled: matchCount === 0,
          run: actions.exportMatches
        }
      ]
    },
    {
      id: 'selector-delete',
      label: 'Delete selector…',
      icon: Trash2,
      shortcut: 'Backspace',
      danger: true,
      separatorBefore: true,
      run: actions.remove
    }
  ]
}

/** Tag rows on the Signals screen, including the scoped export drill-in. */
export function tagMenuEntries(target: TagMenuTarget): MenuEntry[] {
  const { actions, palette, color } = target
  return [
    {
      id: 'tag-filter-captures',
      label: 'Filter captures by tag',
      icon: Search,
      run: actions.filterCaptures
    },
    {
      id: 'tag-rename',
      label: 'Rename',
      icon: Pencil,
      shortcut: 'Enter',
      separatorBefore: true,
      takesFocus: true,
      run: actions.rename
    },
    {
      id: 'tag-duplicate',
      label: 'Duplicate',
      icon: CopyPlus,
      run: actions.duplicate
    },
    {
      id: 'tag-color',
      label: 'Change color',
      icon: Palette,
      emptyLabel: 'No colors available',
      items: palette.map((swatch) => ({
        id: `tag-color-${swatch.value}`,
        // The current colour is named rather than ticked: a tick needs a
        // second item shape, and "(current)" reaches a screen reader as part
        // of the item's own name.
        label: swatch.value === color ? `${swatch.label} (current)` : swatch.label,
        icon: Palette,
        run: () => actions.setColor(swatch.value)
      }))
    },
    {
      id: 'tag-merge',
      label: 'Merge into…',
      icon: Merge,
      separatorBefore: true,
      run: actions.merge
    },
    {
      id: 'tag-export',
      label: 'Export…',
      icon: ExportIcon,
      separatorBefore: true,
      drill: true,
      emptyLabel: 'No export destinations',
      // Other generic destinations remain under the recorded #830 ruling.
      items: [
        {
          id: 'tag-export-evidence',
          label: 'Evidence Package…',
          icon: ExportIcon,
          run: actions.exportCaptures
        },
        {
          id: 'tag-copy-markdown',
          label: 'Copy as markdown',
          icon: Clipboard,
          run: actions.copyMarkdown
        }
      ]
    },
    {
      id: 'tag-delete',
      label: 'Delete tag…',
      icon: Trash2,
      shortcut: 'Backspace',
      danger: true,
      separatorBefore: true,
      run: actions.remove
    }
  ]
}

/**
 * Exhibit and Derived File rows on the Data screen (#1151, X38).
 *
 * Open in viewer accelerates Enter on the focused row (and a double-click);
 * the two copies and Save a copy accelerate buttons on the Properties tab; Verify
 * accelerates the strip's Verify button. A Derived File opens its parent,
 * because it has no viewer of its own; a non-Capture Exhibit opens nothing
 * yet and the item says so rather than vanishing.
 */
export function exhibitMenuEntries(target: ExhibitMenuTarget): MenuEntry[] {
  const { actions, entity, canOpen, hasPath, canSaveCopy } = target
  return [
    {
      id: 'exhibit-open',
      label: entity === 'derived-file' ? 'Open parent in viewer' : 'Open in viewer',
      icon: Eye,
      shortcut: 'Enter',
      disabled: !canOpen,
      run: actions.open
    },
    {
      id: 'exhibit-copy-hash',
      label: 'Copy SHA-256',
      icon: Hash,
      separatorBefore: true,
      run: actions.copyHash
    },
    {
      id: 'exhibit-copy-path',
      label: 'Copy relative path',
      icon: Clipboard,
      disabled: !hasPath,
      run: actions.copyPath
    },
    {
      id: 'exhibit-save-copy',
      label: 'Save a copy…',
      icon: Download,
      disabled: !canSaveCopy,
      run: actions.saveCopy
    },
    {
      id: 'exhibit-verify',
      label: 'Verify',
      icon: ShieldCheck,
      separatorBefore: true,
      run: actions.verify
    }
  ]
}

/**
 * Tree nodes on the Data screen. Show only this is the click; Expand and
 * Collapse below are Shift+click on the twist; Verify is the pane header's
 * Verify listed over the rows the node would list, so a typed search narrows
 * both. On Integrity Exceptions the header's Verify all covers every anchored
 * Exhibit and this covers only the exceptions listed. An item the node cannot
 * take is left out rather than greyed, and a node with nothing beyond Show only
 * this gets no menu at all (`useDataContextMenu`): a menu that only repeats the
 * click is noise.
 */
export function nodeMenuEntries(target: NodeMenuTarget): MenuEntry[] {
  const { actions, hasChildren, hasExhibits } = target
  const entries: MenuEntry[] = [
    {
      id: 'node-show-only',
      label: 'Show only this',
      icon: Target,
      shortcut: 'Enter',
      run: actions.showOnly
    }
  ]
  if (hasChildren) {
    entries.push(
      {
        id: 'node-expand-below',
        label: 'Expand below',
        icon: ChevronsUpDown,
        separatorBefore: true,
        run: actions.expandBelow
      },
      {
        id: 'node-collapse-below',
        label: 'Collapse below',
        icon: ChevronsDownUp,
        run: actions.collapseBelow
      }
    )
  }
  if (hasExhibits) {
    entries.push({
      id: 'node-verify',
      label: 'Verify',
      icon: ShieldCheck,
      separatorBefore: true,
      run: actions.verify
    })
  }
  return entries
}

/**
 * Pooled rows in the Staging group. Commit and Discard are the row's inline
 * buttons; Discard confirms through the same dialog either way. The copied
 * hash is labelled not anchored (X38): a pooled file's digest names bytes the
 * chain does not cover, and a paste that read as evidence would be wrong.
 */
export function stagedMenuEntries(target: StagedMenuTarget): MenuEntry[] {
  const { actions } = target
  return [
    {
      id: 'staged-commit',
      label: 'Commit to the chain',
      icon: Check,
      run: actions.commit
    },
    {
      id: 'staged-discard',
      label: 'Discard…',
      icon: Trash2,
      danger: true,
      run: actions.discard
    },
    {
      id: 'staged-copy-hash',
      label: 'Copy SHA-256 (not anchored)',
      icon: Hash,
      separatorBefore: true,
      run: actions.copyHash
    }
  ]
}

export function snapshotMenuEntries(target: SnapshotMenuTarget): MenuEntry[] {
  if (target.exportRow) {
    return [{ id: 'snapshot-pin', label: 'Unpin from case', icon: Pin, run: target.actions.unpin }]
  }
  const pin: MenuAction = {
    id: 'snapshot-pin',
    label: target.pinned ? 'Unpin from case' : 'Pin to case',
    icon: Pin,
    run: target.actions.togglePin
  }
  return [
    {
      id: 'snapshot-open',
      label: 'Open at archive.org',
      icon: ExternalLink,
      run: target.actions.open
    },
    {
      id: 'snapshot-copy-url',
      label: 'Copy snapshot URL',
      icon: Clipboard,
      run: target.actions.copyUrl
    },
    pin,
    {
      id: 'snapshot-compare',
      label: 'Compare with your capture',
      icon: Columns2,
      separatorBefore: true,
      run: target.actions.compare
    }
  ]
}

export function eventMenuEntries(target: EventMenuTarget): MenuEntry[] {
  return [
    {
      id: 'event-open',
      label: 'Open capture',
      icon: Eye,
      disabled: !target.hasCapture,
      run: target.actions.open
    },
    { id: 'event-copy-url', label: 'Copy URL', icon: Clipboard, run: target.actions.copyUrl },
    {
      id: 'event-recapture',
      label: 'Recapture',
      icon: RefreshCcw,
      separatorBefore: true,
      disabled: !target.hasCapture,
      run: target.actions.recapture
    },
    { id: 'event-clear', label: 'Clear entry', icon: X, run: target.actions.clear }
  ]
}

/**
 * What Copy link text copies: the link's text, else the alternative text of the image it
 * holds (#1727). Empty means the item is turned off, so it never copies an empty string.
 */
export function linkCopyText({
  linkText,
  altText
}: Pick<LinkMenuTarget, 'linkText' | 'altText'>): string {
  return linkText || altText
}

/**
 * Links, images and selections in a stored page (#1708). Nothing here opens the
 * link: a click-through or an external browser would send the Operator to the
 * page's author's choice of URL outside the Case. Capture link queues a background
 * Capture into the viewed Capture's Case and is shown disabled, with its reason,
 * where `captureBlockedReason` refuses the address. Look up in Wayback (#1737) is
 * offered for a web link only, and refused for the same addresses.
 */
export function linkMenuEntries(target: LinkMenuTarget): MenuEntry[] {
  const {
    actions,
    linkUrl,
    imageUrl,
    selectionText,
    hasCapturedCopy,
    isWebLink,
    captureBlockedReason
  } = target
  const entries: MenuEntry[] = []
  if (imageUrl) {
    entries.push({
      id: 'link-copy-image',
      label: 'Copy image address',
      icon: ImageIcon,
      run: actions.copyImageAddress
    })
  }
  if (linkUrl) {
    entries.push(
      {
        id: 'link-copy-address',
        label: 'Copy link address',
        icon: Clipboard,
        separatorBefore: true,
        run: actions.copyLinkAddress
      },
      {
        id: 'link-copy-text',
        label: 'Copy link text',
        icon: Clipboard,
        disabled: !linkCopyText(target),
        run: actions.copyLinkText
      }
    )
    if (hasCapturedCopy) {
      entries.push({
        id: 'link-open-captured',
        label: 'Open captured copy',
        icon: Eye,
        separatorBefore: true,
        run: actions.openCapturedCopy
      })
    }
    entries.push({
      id: 'link-capture',
      label: captureBlockedReason ? `Capture link (${captureBlockedReason})` : 'Capture link',
      icon: Camera,
      separatorBefore: !hasCapturedCopy,
      disabled: captureBlockedReason !== null,
      run: actions.captureLink
    })
    if (isWebLink) {
      entries.push({
        id: 'link-wayback',
        label: captureBlockedReason
          ? `Look up in Wayback (${captureBlockedReason})`
          : 'Look up in Wayback',
        icon: Archive,
        hint: WAYBACK_LINK_DISCLOSURE_HINT,
        disabled: captureBlockedReason !== null,
        run: actions.lookUpInWayback
      })
    }
  }
  if (!linkUrl && !imageUrl && selectionText) {
    entries.push({
      id: 'link-copy-selection',
      label: 'Copy text',
      icon: Clipboard,
      run: actions.copyText
    })
  }
  return entries
}

/** The registry proper: one kind, one action set, one place to change it. */
export function entityMenuEntries(target: EntityMenuTarget): MenuEntry[] {
  switch (target.kind) {
    case 'link':
      return linkMenuEntries(target)
    case 'event':
      return eventMenuEntries(target)
    case 'snapshot':
      return snapshotMenuEntries(target)
    case 'capture':
      return captureMenuEntries(target)
    case 'note':
      return noteMenuEntries(target)
    case 'selector':
      return selectorMenuEntries(target)
    case 'tag':
      return tagMenuEntries(target)
    case 'exhibit':
      return exhibitMenuEntries(target)
    case 'node':
      return nodeMenuEntries(target)
    case 'staged':
      return stagedMenuEntries(target)
  }
}

export function entityMenuHeader(target: EntityMenuTarget): MenuHeader {
  switch (target.kind) {
    case 'link': {
      const [icon, title, noun] = target.linkUrl
        ? [LinkIcon, target.linkUrl, 'Link']
        : target.imageUrl
          ? [ImageIcon, target.imageUrl, 'Image']
          : [TextSelect, target.selectionText, 'Selection']
      return { icon, title, subtitle: noun.toLowerCase(), ariaLabel: `${noun} actions: ${title}` }
    }
    case 'event':
      return {
        icon: Activity,
        title: target.host,
        subtitle: 'event',
        ariaLabel: `Event actions: ${target.host}`
      }
    case 'snapshot':
      return {
        icon: Archive,
        title: target.label,
        subtitle: 'snapshot',
        ariaLabel: `Snapshot actions: ${target.label}`
      }
    case 'capture': {
      const count = target.targetIds.length
      if (count > 1) {
        return {
          icon: Eye,
          title: `${captureNoun(count)} selected`,
          subtitle: `${accelerator('click', { join: '-', macJoin: '-' })} to change the selection`,
          ariaLabel: `Actions for ${captureNoun(count)}`
        }
      }
      return {
        icon: Eye,
        title: target.title,
        subtitle: 'capture',
        ariaLabel: `Capture actions: ${target.title}`
      }
    }
    case 'note':
      return {
        icon: StickyNote,
        title: target.title,
        subtitle: 'note',
        ariaLabel: `Note actions: ${target.title}`
      }
    case 'selector':
      return {
        icon: Crosshair,
        title: target.label,
        subtitle: 'selector',
        ariaLabel: `Selector actions: ${target.label}`
      }
    case 'tag':
      return {
        icon: TagIcon,
        title: target.name,
        subtitle: 'tag',
        ariaLabel: `Tag actions: ${target.name}`
      }
    case 'exhibit':
      return {
        icon: FileText,
        title: target.name,
        subtitle: target.entity === 'derived-file' ? 'derived file' : 'exhibit',
        ariaLabel: `Exhibit actions: ${target.name}`
      }
    case 'node':
      return {
        icon: Folder,
        title: target.label,
        subtitle: 'node',
        ariaLabel: `Node actions: ${target.label}`
      }
    case 'staged':
      return {
        icon: FileText,
        title: target.name,
        subtitle: 'pooled · not anchored',
        ariaLabel: `Pooled file actions: ${target.name}`
      }
  }
}
