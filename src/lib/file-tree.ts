import type { FileEntry } from './ipc'
import { joinPath } from './paths'

export const ROOT = '/'

export interface FolderState {
	entries: FileEntry[] | null
	loading: boolean
	error: string | null
	hint: string | null
}

export type CreateKind = 'dir' | 'file'

export interface Creating {
	dir: string
	kind: CreateKind
}

export interface EntryRow {
	type: 'entry'
	key: string
	path: string
	parent: string
	depth: number
	entry: FileEntry
	expandable: boolean
	open: boolean
}

export type NoteTone = 'muted' | 'error' | 'denied'

export interface NoteRow {
	type: 'note'
	key: string
	dir: string
	depth: number
	text: string
	tone: NoteTone
}

export interface CreateRow {
	type: 'create'
	key: string
	dir: string
	depth: number
	kind: CreateKind
}

export type Row = EntryRow | NoteRow | CreateRow

const NOT_A_FOLDER = /not a directory/i
const PERMISSION_DENIED = /permission denied/i
const NOT_DEBUGGABLE = /not debuggable/i
const APP_DATA = /^\/data\/(?:data|user\/\d+)\/([^/]+)/
const APP_DATA_ROOT = /^\/data\/(data|user\/\d+)\/[^/]+$/
const APP_LIST = /^\/data\/(data|user\/\d+)$/
const PARTLY_HIDDEN = 'Android hides some items in this folder from adb.'
// Mirrors delete_path's refusals in files.rs so the UI explains instead of failing.
const PROTECTED = new Set([
	'/sdcard/Android',
	'/storage/emulated',
	'/storage/emulated/0',
	'/storage/emulated/0/Android',
	'/storage/self',
	'/storage/self/primary',
	'/mnt/sdcard',
	'/data/local/tmp',
])

export const isEntryRow = (row: Row): row is EntryRow => row.type === 'entry'

export const runAsFor = (path: string): string | null =>
	APP_DATA.exec(path)?.[1] ?? null

export const isComplete = (folder: FolderState): boolean =>
	!folder.loading &&
	folder.entries !== null &&
	folder.error === null &&
	folder.hint === null

export const pointsToFile = (folder: FolderState | undefined): boolean =>
	folder?.error != null && NOT_A_FOLDER.test(folder.error)

// A link whose target type is unknown stays expandable until a listing says otherwise.
export const isFolderEntry = (entry: FileEntry): boolean =>
	entry.kind === 'dir' ||
	(entry.kind === 'link' &&
		entry.linkKind !== 'file' &&
		entry.linkKind !== 'other')

export const isExpandable = (
	entry: FileEntry,
	folder: FolderState | undefined,
): boolean => isFolderEntry(entry) && !pointsToFile(folder)

// Names with line breaks can't be addressed safely: shown, not acted on.
export const isActionable = (entry: FileEntry): boolean =>
	!/[\n\r]/.test(entry.name)

export const canOpen = (row: EntryRow, folder?: FolderState): boolean =>
	isActionable(row.entry) &&
	(row.entry.kind === 'file' ||
		(row.entry.kind === 'link' &&
			(row.entry.linkKind === 'file' || pointsToFile(folder))))

export const canSave = (row: EntryRow, folder?: FolderState): boolean =>
	isActionable(row.entry) && (row.expandable || canOpen(row, folder))

export const sortEntries = (entries: FileEntry[]): FileEntry[] =>
	[...entries].sort((a, b) => {
		const folders = Number(isFolderEntry(b)) - Number(isFolderEntry(a))
		if (folders !== 0) return folders
		const x = a.name.toLowerCase()
		const y = b.name.toLowerCase()
		return x < y ? -1 : x > y ? 1 : 0
	})

export const matches = (name: string, query: string): boolean =>
	name.toLowerCase().includes(query.toLowerCase())

export const deleteRefusal = (path: string): string | null => {
	if (path.split('/').length - 1 < 2) {
		return 'Top-level folders are never deleted'
	}
	if (PROTECTED.has(path)) return 'This storage folder is never deleted'
	if (APP_LIST.test(path)) return "This folder holds every app's data"
	if (APP_DATA_ROOT.test(path)) return "An app's data folder is never deleted"
	return null
}

export const friendlyError = (dir: string, error: string): string => {
	if (!NOT_DEBUGGABLE.test(error)) return error
	const app = runAsFor(dir) ?? 'this app'
	return `Android only lets adb into debug builds, and ${app} isn't one. Android Studio can't open it either.`
}

export interface DeniedHelp {
	hint: string
	jump: string | null
}

export const deniedHelp = (dir: string): DeniedHelp => {
	if (dir === '/storage' || dir === '/storage/emulated') {
		return {
			hint: 'Your files are in /storage/emulated/0, the same folder as /sdcard.',
			jump: '/storage/emulated/0',
		}
	}
	if (dir === '/data' || dir.startsWith('/data/')) {
		return {
			hint: 'Your apps’ private files are under /data/data (debug builds only).',
			jump: '/data/data',
		}
	}
	return {
		hint: 'If you know a folder inside it, type its path in the box at the top.',
		jump: null,
	}
}

export const flatten = (
	folders: ReadonlyMap<string, FolderState>,
	expanded: ReadonlySet<string>,
	creating: Creating | null,
): Row[] => {
	const rows: Row[] = []
	const note = (
		dir: string,
		depth: number,
		key: string,
		text: string,
		tone: NoteTone,
	): void => {
		rows.push({
			type: 'note',
			key: `${dir}#${key}`,
			dir,
			depth,
			text,
			tone,
		})
	}
	const walk = (dir: string, depth: number): void => {
		if (creating?.dir === dir) {
			rows.push({
				type: 'create',
				key: `${dir}#create`,
				dir,
				depth,
				kind: creating.kind,
			})
		}
		const folder = folders.get(dir)
		if (!folder || (folder.loading && folder.entries === null)) {
			note(dir, depth, 'loading', 'Loading…', 'muted')
			return
		}
		if (folder.hint !== null) note(dir, depth, 'hint', folder.hint, 'muted')
		const entries = folder.entries ?? []
		if (folder.error !== null && !pointsToFile(folder)) {
			const denied = PERMISSION_DENIED.test(folder.error)
			if (denied && entries.length > 0) {
				note(dir, depth, 'error', PARTLY_HIDDEN, 'muted')
			} else {
				note(
					dir,
					depth,
					'error',
					friendlyError(dir, folder.error),
					denied ? 'denied' : 'error',
				)
			}
		}
		if (folder.error === null && entries.length === 0) {
			note(dir, depth, 'empty', 'Empty folder', 'muted')
		}
		for (const entry of entries) {
			const path = joinPath(dir, entry.name)
			const child = folders.get(path)
			const expandable = isExpandable(entry, child)
			const open = expandable && expanded.has(path)
			rows.push({
				type: 'entry',
				key: path,
				path,
				parent: dir,
				depth,
				entry,
				expandable,
				open,
			})
			if (open) walk(path, depth + 1)
		}
	}
	walk(ROOT, 0)
	return rows
}
