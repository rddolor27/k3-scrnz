import { useEffect, useSyncExternalStore } from 'react'

import {
	type FolderState,
	isComplete,
	isFolderEntry,
	ROOT,
	runAsFor,
	sortEntries,
} from '../lib/file-tree'
import { type FileEntry, listDir, listPackages } from '../lib/ipc'
import { joinPath, parentPath } from '../lib/paths'

export interface Selection {
	paths: ReadonlySet<string>
	lead: string | null
	anchor: string | null
}

interface TreeData {
	folders: ReadonlyMap<string, FolderState>
	expanded: ReadonlySet<string>
	selection: Selection
}

export interface TreeActions {
	toggle: (path: string) => void
	expand: (path: string) => void
	collapse: (path: string) => void
	collapseAll: () => void
	reload: (paths: readonly string[]) => void
	refresh: () => void
	// Resolves to an error message, or null once the path is shown and selected.
	reveal: (path: string) => Promise<string | null>
	select: (selection: Selection) => void
}

export type FileTree = TreeData & TreeActions

interface TreeStore {
	subscribe: (listener: () => void) => () => void
	snapshot: () => TreeData
	actions: TreeActions
}

export const EMPTY_SELECTION: Selection = {
	paths: new Set(),
	lead: null,
	anchor: null,
}

export const single = (path: string): Selection => ({
	paths: new Set([path]),
	lead: path,
	anchor: path,
})

const APP_LIST = /^\/data\/(?:data|user\/\d+)$/
const PERMISSION_DENIED = /permission denied/i

const virtualFolder = (name: string): FileEntry => ({
	name,
	kind: 'dir',
	size: 0,
	modified: 0,
	mode: '',
	linkTarget: null,
	linkKind: null,
})

// The shell user can pass through /data and /data/data but can't list them.
const reachableChildren = async (
	serial: string,
	path: string,
): Promise<FolderState | null> => {
	if (path === '/data') {
		return {
			entries: ['data', 'local'].map(virtualFolder),
			loading: false,
			error: null,
			hint: 'Android hides this folder from adb; these are the parts adb can reach.',
		}
	}
	if (APP_LIST.test(path)) {
		const packages = await listPackages(serial)
		return {
			entries: packages.map(virtualFolder),
			loading: false,
			error: null,
			hint: "Apps you installed. Debug builds open here, as in Android Studio; Android keeps other apps' folders closed.",
		}
	}
	return null
}

const fetchFolder = async (
	serial: string,
	path: string,
): Promise<FolderState> => {
	const runAs = runAsFor(path)
	try {
		const listing = await listDir(serial, { path, runAs })
		if (
			runAs === null &&
			listing.error !== null &&
			PERMISSION_DENIED.test(listing.error)
		) {
			const reachable = await reachableChildren(serial, path)
			if (reachable) return reachable
		}
		return {
			entries: listing.entries,
			loading: false,
			error: listing.error,
			hint: null,
		}
	} catch (e) {
		return { entries: null, loading: false, error: String(e), hint: null }
	}
}

const isInside = (path: string, dir: string): boolean =>
	path.startsWith(dir === ROOT ? ROOT : `${dir}/`)

const createStore = (serial: string): TreeStore => {
	let data: TreeData = {
		folders: new Map(),
		expanded: new Set(),
		selection: EMPTY_SELECTION,
	}
	const listeners = new Set<() => void>()
	const pending = new Map<string, Promise<FolderState>>()
	// Children reached by path inside folders Android won't list in full.
	const extras = new Map<string, Set<string>>()

	const update = (next: Partial<TreeData>): void => {
		data = { ...data, ...next }
		for (const listener of listeners) listener()
	}

	const withExtras = (path: string, folder: FolderState): FolderState => {
		const names = extras.get(path)
		if (!names) return folder
		if (isComplete(folder)) {
			extras.delete(path)
			return folder
		}
		const entries = folder.entries ?? []
		const missing = [...names].filter(
			(name) => !entries.some((entry) => entry.name === name),
		)
		return missing.length === 0
			? folder
			: {
					...folder,
					entries: sortEntries([
						...entries,
						...missing.map(virtualFolder),
					]),
				}
	}

	const setFolder = (path: string, folder: FolderState): void => {
		update({
			folders: new Map(data.folders).set(path, withExtras(path, folder)),
		})
	}

	const load = (path: string): Promise<FolderState> => {
		const inflight = pending.get(path)
		if (inflight) return inflight
		const known = data.folders.get(path)
		setFolder(path, {
			entries: known?.entries ?? null,
			loading: true,
			error: null,
			hint: known?.hint ?? null,
		})
		const request = fetchFolder(serial, path).then((folder) => {
			pending.delete(path)
			setFolder(path, folder)
			return data.folders.get(path) ?? folder
		})
		pending.set(path, request)
		return request
	}

	const ensure = (path: string): Promise<FolderState> => {
		const known = data.folders.get(path)
		return known && !known.loading ? Promise.resolve(known) : load(path)
	}

	const isShown = (path: string): boolean => {
		for (let dir = parentPath(path); dir !== ROOT; dir = parentPath(dir)) {
			if (!data.expanded.has(dir)) return false
		}
		return true
	}

	const addExtra = (dir: string, name: string): void => {
		const names = extras.get(dir) ?? new Set<string>()
		names.add(name)
		extras.set(dir, names)
		const folder = data.folders.get(dir)
		if (folder) setFolder(dir, folder)
	}

	const expand = (path: string): void => {
		if (!data.expanded.has(path)) {
			update({ expanded: new Set(data.expanded).add(path) })
		}
		const known = data.folders.get(path)
		if (!known || (known.error !== null && !known.loading)) void load(path)
	}

	const collapse = (path: string): void => {
		if (!data.expanded.has(path)) return
		const expanded = new Set(data.expanded)
		expanded.delete(path)
		const { selection } = data
		// As in any tree view, a selection inside a folder moves to it when it closes.
		const hidden =
			(selection.lead !== null && isInside(selection.lead, path)) ||
			[...selection.paths].some((selected) => isInside(selected, path))
		update({ expanded, selection: hidden ? single(path) : selection })
	}

	const collapseAll = (): void => {
		const { lead } = data.selection
		const top = lead === null ? null : `/${lead.split('/')[1] ?? ''}`
		update({
			expanded: new Set(),
			selection:
				top === null || top === ROOT ? EMPTY_SELECTION : single(top),
		})
	}

	const reload = (paths: readonly string[]): void => {
		for (const path of new Set(paths)) {
			if (path === ROOT || data.folders.has(path)) void load(path)
		}
	}

	const reveal = async (target: string): Promise<string | null> => {
		const parts = target.split('/').filter(Boolean)
		let dir = ROOT
		for (const name of parts) {
			const folder = await ensure(dir)
			const path = joinPath(dir, name)
			if (!folder.entries?.some((entry) => entry.name === name)) {
				if (isComplete(folder))
					return `${path} doesn't exist on the device`
				addExtra(dir, name)
			}
			if (dir !== ROOT && !data.expanded.has(dir)) {
				update({ expanded: new Set(data.expanded).add(dir) })
			}
			dir = path
		}
		if (parts.length === 0) {
			update({ selection: EMPTY_SELECTION })
			return null
		}
		const entry = data.folders
			.get(parentPath(target))
			?.entries?.find((e) => e.name === parts[parts.length - 1])
		if (entry && isFolderEntry(entry)) expand(target)
		update({ selection: single(target) })
		return null
	}

	return {
		subscribe: (listener) => {
			listeners.add(listener)
			return (): void => {
				listeners.delete(listener)
			}
		},
		snapshot: () => data,
		actions: {
			toggle: (path) =>
				data.expanded.has(path) ? collapse(path) : expand(path),
			expand,
			collapse,
			collapseAll,
			reload,
			refresh: () =>
				reload([ROOT, ...[...data.expanded].filter(isShown)]),
			reveal,
			select: (selection) => update({ selection }),
		},
	}
}

// One tree per device outlives the view, so folders stay open across tab switches.
const stores = new Map<string, TreeStore>()

const storeFor = (serial: string): TreeStore => {
	const known = stores.get(serial)
	if (known) return known
	const store = createStore(serial)
	stores.set(serial, store)
	return store
}

export const useFileTree = (serial: string): FileTree => {
	const store = storeFor(serial)
	const data = useSyncExternalStore(store.subscribe, store.snapshot)

	useEffect(() => {
		store.actions.refresh()
	}, [store])

	return { ...data, ...store.actions }
}
