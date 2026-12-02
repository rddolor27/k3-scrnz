import './FileExplorer.css'

import { useVirtualizer } from '@tanstack/react-virtual'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { open as pickFiles } from '@tauri-apps/plugin-dialog'
import {
	type JSX,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from 'react'

import {
	canOpen,
	canSave,
	type CreateKind,
	type Creating,
	deleteRefusal,
	type DeniedHelp,
	deniedHelp,
	type EntryRow,
	flatten,
	isActionable,
	isEntryRow,
	matches,
	ROOT,
	runAsFor,
} from '../lib/file-tree'
import {
	deletePath,
	type DeviceItem,
	type FileLocation,
	listPackages,
	makeDir,
	makeFile,
	openFile,
	revealFile,
	saveAs,
	uploadPath,
} from '../lib/ipc'
import { error, warn } from '../lib/log'
import { appDataRoot, formatSize, formatTime, joinPath } from '../lib/paths'
import {
	EMPTY_SELECTION,
	type Selection,
	single,
	useFileTree,
} from '../state/files'
import { ContextMenu, type MenuEntry } from './ContextMenu'
import { Icon, type IconName } from './Icon'
import { IconButton } from './IconButton'

const ROW_H = 24
const OVERSCAN = 12
const INDENT_PX = 16
const QUICK_PATHS = [
	{ path: '/sdcard', label: '/sdcard' },
	{ path: '/sdcard/Download', label: 'Download' },
	{ path: '/data/local/tmp', label: '/data/local/tmp' },
]

type Status =
	| { kind: 'busy' | 'info' | 'error'; text: string }
	| { kind: 'file'; text: string; localPath: string; warning: string | null }

interface MenuState {
	x: number
	y: number
	empty: boolean
}

interface DropTarget {
	dir: string | null
}

const count = (n: number, noun: string): string =>
	`${n} ${noun}${n === 1 ? '' : 's'}`

const baseName = (localPath: string): string =>
	localPath.split(/[\\/]/).pop() ?? localPath

const at = (path: string): FileLocation => ({ path, runAs: runAsFor(path) })

const isInside = (path: string, dir: string): boolean =>
	path.startsWith(dir === ROOT ? ROOT : `${dir}/`)

// Drops `.` segments; `..` is refused so a typed path can't climb out of what it names.
const normalizePath = (raw: string): string | null => {
	const text = raw.trim()
	if (!text.startsWith('/')) return null
	const parts = text.split('/').filter((part) => part !== '' && part !== '.')
	if (parts.includes('..')) return null
	return `/${parts.join('/')}`
}

const isValidName = (name: string): boolean =>
	name !== '' && name !== '.' && name !== '..' && !/[/\n\r\0]/.test(name)

const isPrintable = (e: ReactKeyboardEvent): boolean =>
	e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey

const ENDS_SEARCH = new Set([
	'ArrowLeft',
	'ArrowRight',
	'Delete',
	'End',
	'Enter',
	'F5',
	'Home',
	'PageDown',
	'PageUp',
	'Tab',
])

interface FileExplorerProps {
	serial: string
}

export const FileExplorer = ({ serial }: FileExplorerProps): JSX.Element => {
	const tree = useFileTree(serial)
	const [status, setStatus] = useState<Status | null>(null)
	const [confirming, setConfirming] = useState<EntryRow[] | null>(null)
	const [creating, setCreating] = useState<Creating | null>(null)
	const [menu, setMenu] = useState<MenuState | null>(null)
	const [search, setSearch] = useState<string | null>(null)
	const [drop, setDrop] = useState<DropTarget | null>(null)
	const gridRef = useRef<HTMLDivElement>(null)
	const scrollRef = useRef<HTMLDivElement>(null)
	const pendingScroll = useRef<string | null>(tree.selection.lead)
	const dropKey = useRef<string | null>(null)
	const baseId = useId()

	const rows = flatten(tree.folders, tree.expanded, creating)
	const entryRows = rows.filter(isEntryRow)
	const { selection } = tree
	const lead = entryRows.find((row) => row.path === selection.lead) ?? null
	const leadIndex = lead ? rows.indexOf(lead) : -1
	const selectedRows = entryRows.filter((row) =>
		selection.paths.has(row.path),
	)
	const actionable = selectedRows.filter((row) => isActionable(row.entry))
	const savable = actionable.filter((row) =>
		canSave(row, tree.folders.get(row.path)),
	)
	const targetDir =
		lead && isActionable(lead.entry)
			? lead.expandable
				? lead.path
				: lead.parent
			: null
	const refusal =
		actionable.map((row) => deleteRefusal(row.path)).find(Boolean) ?? null
	const leadOpens =
		lead !== null &&
		!lead.expandable &&
		canOpen(lead, tree.folders.get(lead.path))
	const busy = status?.kind === 'busy'
	const leadRunAs = lead ? runAsFor(lead.path) : null
	const rowId = (index: number): string => `${baseId}-row-${index}`

	const focusGrid = (): void => gridRef.current?.focus()

	const run = async (
		busyText: string,
		action: () => Promise<Status | null>,
	): Promise<void> => {
		setStatus({ kind: 'busy', text: busyText })
		try {
			setStatus(await action())
		} catch (e) {
			setStatus({ kind: 'error', text: String(e) })
			void warn(`file explorer: ${busyText} failed: ${String(e)}`)
		}
	}

	const upload = async (paths: string[], dir: string): Promise<void> => {
		await run(
			`Uploading ${count(paths.length, 'file')} to ${dir}…`,
			async () => {
				const failed: string[] = []
				let last: string | null = null
				for (const local of paths) {
					try {
						last = await uploadPath(serial, local, at(dir))
					} catch (e) {
						failed.push(`${baseName(local)}: ${String(e)}`)
					}
				}
				tree.reload([dir])
				if (dir !== ROOT) tree.expand(dir)
				if (paths.length === 1 && last !== null) {
					pendingScroll.current = last
					tree.select(single(last))
				}
				const done = paths.length - failed.length
				if (failed.length > 0) {
					void warn(
						`file explorer: upload failed: ${failed.join(' · ')}`,
					)
					return {
						kind: 'error',
						text: `Uploaded ${done} of ${paths.length}. ${failed.join(' · ')}`,
					}
				}
				return {
					kind: 'info',
					text: `Uploaded ${count(done, 'file')} to ${dir}`,
				}
			},
		)
	}

	const latest = useRef({ targetDir, upload })

	useEffect(() => {
		latest.current = { targetDir, upload }
	})

	// Fine here: nothing from the virtualizer is passed to a memoised child.
	// eslint-disable-next-line react-hooks/incompatible-library
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => ROW_H,
		overscan: OVERSCAN,
		getItemKey: (index) => rows[index]?.key ?? index,
	})

	useEffect(() => {
		const key = pendingScroll.current
		if (key === null) return
		const index = rows.findIndex((row) => row.key === key)
		if (index < 0) return
		pendingScroll.current = null
		virtualizer.scrollToIndex(index, { align: 'auto' })
	})

	useEffect(() => {
		let live = true
		let unlisten: (() => void) | null = null

		// Only the explorer under the cursor takes a drop, never a hidden one.
		const targetAt = (position: {
			x: number
			y: number
		}): DropTarget | null => {
			const host = scrollRef.current
			if (!host) return null
			const top = document.elementFromPoint(
				position.x / window.devicePixelRatio,
				position.y / window.devicePixelRatio,
			)
			if (top === null || !host.contains(top)) return null
			const dir = top.closest<HTMLElement>('[data-dir]')?.dataset.dir
			return { dir: dir ?? latest.current.targetDir }
		}

		const show = (target: DropTarget | null): void => {
			const key = target === null ? null : (target.dir ?? '')
			if (dropKey.current === key) return
			dropKey.current = key
			setDrop(target)
		}

		getCurrentWebview()
			.onDragDropEvent((event) => {
				const drag = event.payload
				if (drag.type === 'leave') {
					show(null)
					return
				}
				const target = targetAt(drag.position)
				if (drag.type !== 'drop') {
					show(target)
					return
				}
				show(null)
				if (target?.dir != null && drag.paths.length > 0) {
					void latest.current.upload(drag.paths, target.dir)
				}
			})
			.then((fn) => {
				if (live) unlisten = fn
				else fn()
			})
			.catch((e: unknown) => {
				void error(
					`file explorer: drag and drop unavailable: ${String(e)}`,
				)
			})

		return (): void => {
			live = false
			unlisten?.()
		}
	}, [])

	const goTo = (raw: string): void => {
		const path = normalizePath(raw)
		if (path === null) {
			setStatus({
				kind: 'error',
				text: 'Enter an absolute device path without "..", e.g. /sdcard/Download',
			})
			return
		}
		setSearch(null)
		pendingScroll.current = path
		tree.reveal(path)
			.then((problem) => {
				if (problem !== null) {
					pendingScroll.current = null
					setStatus({ kind: 'error', text: problem })
					return
				}
				setStatus((s) => (s?.kind === 'error' ? null : s))
				focusGrid()
			})
			.catch((e: unknown) => {
				pendingScroll.current = null
				setStatus({ kind: 'error', text: String(e) })
			})
	}

	const select = (next: Selection, scrollTo: string | null): void => {
		if (scrollTo !== null) pendingScroll.current = scrollTo
		tree.select(next)
	}

	const rangeTo = (path: string, keep: ReadonlySet<string>): Selection => {
		const anchor = selection.anchor ?? path
		const from = entryRows.findIndex((row) => row.path === anchor)
		const to = entryRows.findIndex((row) => row.path === path)
		if (from < 0 || to < 0) return single(path)
		const paths = new Set(keep)
		for (const row of entryRows.slice(
			Math.min(from, to),
			Math.max(from, to) + 1,
		)) {
			paths.add(row.path)
		}
		return { paths, lead: path, anchor }
	}

	const moveTo = (row: EntryRow | undefined, extend: boolean): void => {
		if (!row) return
		select(
			extend ? rangeTo(row.path, new Set()) : single(row.path),
			row.path,
		)
	}

	const openOnPc = (row: EntryRow): void => {
		if (busy) return
		void run(`Opening ${row.entry.name}…`, async () => {
			const opened = await openFile(serial, at(row.path))
			return opened.launched
				? {
						kind: 'file',
						text: `Opened ${row.entry.name} from`,
						localPath: opened.path,
						warning: null,
					}
				: {
						kind: 'file',
						text: `Copied ${row.entry.name} to`,
						localPath: opened.path,
						warning:
							'Not opened: Windows would run it as a program. Check it before you open it.',
					}
		})
	}

	const activate = (row: EntryRow): void => {
		if (!isActionable(row.entry)) return
		if (row.expandable) tree.toggle(row.path)
		else if (canOpen(row, tree.folders.get(row.path))) openOnPc(row)
	}

	const saveRows = (targets: EntryRow[]): void => {
		if (busy || targets.length === 0) return
		const items: DeviceItem[] = targets.map((row) => ({
			...at(row.path),
			dir: row.expandable,
		}))
		const [first] = targets
		const label =
			targets.length === 1 && first
				? first.entry.name
				: count(targets.length, 'item')
		void run(`Saving ${label}…`, async () => {
			const saved = await saveAs(serial, items)
			if (!saved) return null
			const failed = saved.failed.length
			const oneFile = items.length === 1 && !items[0]?.dir
			return {
				kind: 'file',
				text: oneFile
					? `Saved ${label} to`
					: `Saved ${count(saved.files, 'file')} to`,
				localPath: saved.path,
				warning:
					failed === 0
						? null
						: `${failed} couldn't be read: ${saved.failed.slice(0, 3).join(', ')}${failed > 3 ? ', …' : ''}`,
			}
		})
	}

	const pickAndUpload = (dir: string): void => {
		if (busy) return
		pickFiles({ multiple: true, title: `Upload files to ${dir}` })
			.then((picked) => {
				if (Array.isArray(picked) && picked.length > 0) {
					void upload(picked, dir)
				}
			})
			.catch((e: unknown) => {
				void warn(`file explorer: file picker failed: ${String(e)}`)
				setStatus({ kind: 'error', text: String(e) })
			})
	}

	const startCreate = (kind: CreateKind): void => {
		if (busy || targetDir === null) return
		setConfirming(null)
		setCreating({ dir: targetDir, kind })
		if (targetDir !== ROOT) tree.expand(targetDir)
		pendingScroll.current = `${targetDir}#create`
	}

	const cancelCreate = (): void => {
		setCreating(null)
		focusGrid()
	}

	const create = (dir: string, kind: CreateKind, name: string): void => {
		setCreating(null)
		focusGrid()
		const path = joinPath(dir, name)
		void run(`Creating ${name}…`, async () => {
			if (kind === 'dir') await makeDir(serial, at(path))
			else await makeFile(serial, at(path))
			tree.reload([dir])
			select(single(path), path)
			return { kind: 'info', text: `Created ${path}` }
		})
	}

	const requestDelete = (targets: EntryRow[]): void => {
		if (busy || targets.length === 0) return
		const refused = targets
			.map((row) => deleteRefusal(row.path))
			.find(Boolean)
		if (refused) {
			setStatus({ kind: 'error', text: refused })
			return
		}
		setCreating(null)
		setConfirming(targets)
	}

	const cancelDelete = (): void => {
		setConfirming(null)
		focusGrid()
	}

	const remove = (targets: EntryRow[]): void => {
		setConfirming(null)
		focusGrid()
		const [first] = targets
		const label =
			targets.length === 1 && first
				? first.path
				: count(targets.length, 'item')
		void run(`Deleting ${label}…`, async () => {
			const failed: string[] = []
			for (const row of targets) {
				try {
					await deletePath(serial, at(row.path))
				} catch (e) {
					failed.push(`${row.entry.name}: ${String(e)}`)
				}
			}
			tree.reload(targets.map((row) => row.parent))
			const parent = first?.parent ?? ROOT
			select(
				parent === ROOT ? EMPTY_SELECTION : single(parent),
				parent === ROOT ? null : parent,
			)
			if (failed.length > 0) {
				void warn(`file explorer: delete failed: ${failed.join(' · ')}`)
				return { kind: 'error', text: failed.join(' · ') }
			}
			return { kind: 'info', text: `Deleted ${label}` }
		})
	}

	const copyPaths = (targets: EntryRow[]): void => {
		const [first] = targets
		if (!first) return
		const text = targets.map((row) => row.path).join('\n')
		writeText(text)
			.then(() =>
				setStatus({
					kind: 'info',
					text:
						targets.length === 1
							? `Copied ${first.path}`
							: `Copied ${count(targets.length, 'path')}`,
				}),
			)
			.catch((e: unknown) => {
				void warn(
					`file explorer: copying the path failed: ${String(e)}`,
				)
				setStatus({ kind: 'error', text: String(e) })
			})
	}

	const synchronize = (targets: EntryRow[]): void => {
		if (targets.length === 0) {
			tree.refresh()
			return
		}
		const dirs = targets.map((row) =>
			row.expandable ? row.path : row.parent,
		)
		const nested = entryRows
			.filter(
				(row) =>
					row.open && dirs.some((dir) => isInside(row.path, dir)),
			)
			.map((row) => row.path)
		tree.reload([...targets.map((row) => row.parent), ...dirs, ...nested])
	}

	const findMatch = (
		query: string,
		step: number,
		skipCurrent: boolean,
	): EntryRow | undefined => {
		const total = entryRows.length
		const start = Math.max(
			0,
			entryRows.findIndex((row) => row.path === selection.lead),
		)
		for (let offset = skipCurrent ? 1 : 0; offset < total; offset += 1) {
			const row =
				entryRows[(((start + step * offset) % total) + total) % total]
			if (row && matches(row.entry.name, query)) return row
		}
		return undefined
	}

	const searchKey = (
		e: ReactKeyboardEvent<HTMLDivElement>,
		query: string,
	): boolean => {
		if (e.key === 'Escape') {
			setSearch(null)
		} else if (e.key === 'Backspace') {
			const next = query.slice(0, -1)
			setSearch(next === '' ? null : next)
		} else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			moveTo(
				findMatch(query, e.key === 'ArrowDown' ? 1 : -1, true),
				false,
			)
		} else if (isPrintable(e)) {
			const next = query + e.key
			setSearch(next)
			moveTo(findMatch(next, 1, false), false)
		} else if (ENDS_SEARCH.has(e.key) || e.ctrlKey || e.metaKey) {
			setSearch(null)
			return false
		} else {
			return true
		}
		e.preventDefault()
		return true
	}

	const onGridKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
		if (e.target !== e.currentTarget) return
		if (search !== null && searchKey(e, search)) return
		const ctrl = e.ctrlKey || e.metaKey
		const index = lead ? entryRows.indexOf(lead) : -1
		const page = Math.max(
			1,
			Math.floor((scrollRef.current?.clientHeight ?? ROW_H) / ROW_H) - 1,
		)
		const step = (by: number): void => {
			const next =
				index < 0
					? by > 0
						? 0
						: entryRows.length - 1
					: Math.min(entryRows.length - 1, Math.max(0, index + by))
			moveTo(entryRows[next], e.shiftKey)
		}
		if (ctrl && e.key.toLowerCase() === 'a') {
			select(
				{
					paths: new Set(entryRows.map((row) => row.path)),
					lead: selection.lead,
					anchor: selection.anchor,
				},
				null,
			)
		} else if (ctrl && e.key.toLowerCase() === 'c') {
			copyPaths(actionable)
		} else if (ctrl && e.key.toLowerCase() === 's') {
			saveRows(savable)
		} else if (e.key === 'ArrowDown') {
			step(1)
		} else if (e.key === 'ArrowUp') {
			step(-1)
		} else if (e.key === 'PageDown') {
			step(page)
		} else if (e.key === 'PageUp') {
			step(-page)
		} else if (e.key === 'Home') {
			moveTo(entryRows[0], e.shiftKey)
		} else if (e.key === 'End') {
			moveTo(entryRows[entryRows.length - 1], e.shiftKey)
		} else if (e.key === 'ArrowRight' && lead?.expandable) {
			const child = entryRows[index + 1]
			if (!lead.open) tree.expand(lead.path)
			else if (child?.parent === lead.path) moveTo(child, false)
		} else if (e.key === 'ArrowLeft' && lead) {
			if (lead.open) tree.collapse(lead.path)
			else
				moveTo(
					entryRows.find((row) => row.path === lead.parent),
					false,
				)
		} else if (e.key === 'Enter' && lead && !e.repeat) {
			activate(lead)
		} else if (e.key === 'Delete') {
			requestDelete(actionable)
		} else if (e.key === 'F5') {
			tree.refresh()
		} else if (e.key === 'Escape') {
			setCreating(null)
			setConfirming(null)
		} else if (isPrintable(e) && e.key !== ' ') {
			setSearch(e.key)
			moveTo(findMatch(e.key, 1, false), false)
		} else {
			return
		}
		e.preventDefault()
	}

	const onRowMouseDown = (row: EntryRow, e: ReactMouseEvent): void => {
		setSearch(null)
		if (e.button === 2) {
			if (!selection.paths.has(row.path)) select(single(row.path), null)
			return
		}
		if (e.button !== 0) return
		const ctrl = e.ctrlKey || e.metaKey
		if (e.shiftKey) {
			select(rangeTo(row.path, ctrl ? selection.paths : new Set()), null)
		} else if (ctrl) {
			const paths = new Set(selection.paths)
			if (paths.has(row.path)) paths.delete(row.path)
			else paths.add(row.path)
			select({ paths, lead: row.path, anchor: row.path }, null)
		} else {
			select(single(row.path), null)
		}
	}

	const onGridContextMenu = (e: ReactMouseEvent<HTMLDivElement>): void => {
		if (e.target instanceof HTMLInputElement) return
		e.preventDefault()
		const onRow =
			e.target instanceof Element &&
			e.target.closest('[data-path]') !== null
		if (e.target !== e.currentTarget) {
			setMenu({ x: e.clientX, y: e.clientY, empty: !onRow })
			return
		}
		const box = (
			leadIndex >= 0 ? document.getElementById(rowId(leadIndex)) : null
		)?.getBoundingClientRect()
		const grid = e.currentTarget.getBoundingClientRect()
		setMenu({
			x: box ? box.left + 32 : grid.left + 32,
			y: box ? box.bottom : grid.top + 32,
			empty: lead === null,
		})
	}

	const closeMenu = (): void => {
		setMenu(null)
		focusGrid()
	}

	const rowMenu = (): MenuEntry[] => {
		const openItem: MenuEntry =
			lead?.expandable && isActionable(lead.entry)
				? {
						label: lead.open ? 'Collapse' : 'Expand',
						icon: lead.open ? 'chevronDown' : 'chevronRight',
						shortcut: lead.open ? '←' : '→',
						onSelect: () => tree.toggle(lead.path),
					}
				: {
						label: 'Open',
						icon: 'open',
						shortcut: 'Enter',
						disabled: busy || !leadOpens,
						onSelect: (): void => {
							if (lead) openOnPc(lead)
						},
					}
		const noTarget = busy || targetDir === null
		return [
			openItem,
			{
				label: 'Save As…',
				icon: 'download',
				shortcut: 'Ctrl+S',
				disabled: busy || savable.length === 0,
				onSelect: () => saveRows(savable),
			},
			'separator',
			{
				label: 'Upload Files…',
				icon: 'upload',
				disabled: noTarget,
				onSelect: (): void => {
					if (targetDir !== null) pickAndUpload(targetDir)
				},
			},
			{
				label: 'New Folder…',
				icon: 'folderPlus',
				disabled: noTarget,
				onSelect: () => startCreate('dir'),
			},
			{
				label: 'New File…',
				icon: 'filePlus',
				disabled: noTarget,
				onSelect: () => startCreate('file'),
			},
			'separator',
			{
				label: 'Copy Path',
				icon: 'copy',
				shortcut: 'Ctrl+C',
				disabled: actionable.length === 0,
				onSelect: () => copyPaths(actionable),
			},
			{
				label: 'Synchronize',
				icon: 'refresh',
				onSelect: () => synchronize(selectedRows),
			},
			'separator',
			{
				label: 'Delete…',
				icon: 'trash',
				shortcut: 'Del',
				danger: true,
				hint: refusal ?? undefined,
				disabled: busy || actionable.length === 0 || refusal !== null,
				onSelect: () => requestDelete(actionable),
			},
		]
	}

	const emptyMenu = (): MenuEntry[] => [
		{
			label: 'Synchronize',
			icon: 'refresh',
			shortcut: 'F5',
			onSelect: tree.refresh,
		},
		{
			label: 'Collapse All',
			icon: 'collapse',
			disabled: tree.expanded.size === 0,
			onSelect: tree.collapseAll,
		},
	]

	const virtualItems = virtualizer.getVirtualItems()
	const leadShown = virtualItems.some((item) => item.index === leadIndex)
	const searchMiss =
		search !== null &&
		!entryRows.some((row) => matches(row.entry.name, search))
	const [onlyTarget] = confirming ?? []

	return (
		<div className='explorer'>
			<div className='explorer-bar'>
				<span className='tool-group'>
					<IconButton
						icon='refresh'
						label='Synchronize'
						hint='Synchronize: reload every open folder from the device (F5)'
						onClick={tree.refresh}
					/>
					<IconButton
						icon='collapse'
						label='Collapse All'
						disabled={tree.expanded.size === 0}
						onClick={tree.collapseAll}
					/>
				</span>
				<PathInput
					key={selection.lead ?? ROOT}
					path={selection.lead ?? ROOT}
					onSubmit={goTo}
				/>
				{leadRunAs !== null && (
					<span
						className='badge wait'
						title='Read and changed through run-as, like Android Studio does for debug builds'
					>
						run-as {leadRunAs}
					</span>
				)}
				<span className='tool-group' role='group' aria-label='Go to'>
					{QUICK_PATHS.map(({ path, label }) => (
						<button
							key={path}
							title={`Go to ${path}`}
							onClick={() => goTo(path)}
						>
							{label}
						</button>
					))}
				</span>
				<AppDataPicker
					serial={serial}
					onOpen={(pkg) => goTo(appDataRoot(pkg))}
				/>
			</div>
			<div className='explorer-bar'>
				<button
					disabled={busy || !leadOpens}
					title='Open the file on this PC (Enter or double-click)'
					onClick={() => {
						if (lead) openOnPc(lead)
					}}
				>
					<Icon name='open' />
					Open
				</button>
				<button
					disabled={busy || savable.length === 0}
					title='Save the selection to this PC (Ctrl+S)'
					onClick={() => saveRows(savable)}
				>
					<Icon name='download' />
					Save As…
				</button>
				<button
					disabled={busy || targetDir === null}
					title={
						targetDir === null
							? 'Select a folder to upload into'
							: `Upload files from this PC into ${targetDir}`
					}
					onClick={() => {
						if (targetDir !== null) pickAndUpload(targetDir)
					}}
				>
					<Icon name='upload' />
					Upload…
				</button>
				<button
					disabled={busy || targetDir === null}
					title={
						targetDir === null
							? 'Select a folder to create it in'
							: `Create a folder in ${targetDir}`
					}
					onClick={() => startCreate('dir')}
				>
					<Icon name='folderPlus' />
					New Folder
				</button>
				<button
					disabled={busy || targetDir === null}
					title={
						targetDir === null
							? 'Select a folder to create it in'
							: `Create an empty file in ${targetDir}`
					}
					onClick={() => startCreate('file')}
				>
					<Icon name='filePlus' />
					New File
				</button>
				<span className='spacer' />
				<button
					disabled={actionable.length === 0}
					title='Copy the full device path (Ctrl+C)'
					onClick={() => copyPaths(actionable)}
				>
					<Icon name='copy' />
					Copy Path
				</button>
				<button
					disabled={
						busy || actionable.length === 0 || refusal !== null
					}
					title={
						refusal ??
						(actionable.length > 0
							? 'Delete the selection (Del)'
							: 'Select files or folders to delete')
					}
					onClick={() => requestDelete(actionable)}
				>
					<Icon name='trash' />
					Delete
				</button>
			</div>

			{confirming && (
				<div
					className='confirm'
					onKeyDown={(e) => {
						if (e.key === 'Escape') cancelDelete()
					}}
				>
					<span>
						{confirming.length === 1 && onlyTarget ? (
							<>
								Delete <code>{onlyTarget.path}</code>
								{onlyTarget.entry.kind === 'dir'
									? ' and everything in it'
									: ''}
							</>
						) : (
							<>
								Delete {count(confirming.length, 'item')}
								{confirming.some(
									(row) => row.entry.kind === 'dir',
								)
									? ' and everything in the folders'
									: ''}
							</>
						)}
						? This can't be undone.
					</span>
					<button
						className='danger'
						onClick={() => remove(confirming)}
					>
						<Icon name='trash' />
						Delete
					</button>
					<button autoFocus onClick={cancelDelete}>
						Cancel
					</button>
				</div>
			)}

			<div
				ref={gridRef}
				className='tree'
				role='treegrid'
				aria-label='Device files'
				aria-multiselectable='true'
				aria-activedescendant={leadShown ? rowId(leadIndex) : undefined}
				tabIndex={0}
				onKeyDown={onGridKeyDown}
				onContextMenu={onGridContextMenu}
				onBlur={() => setSearch(null)}
			>
				<div className='tree-header' role='row'>
					<span role='columnheader'>Name</span>
					<span role='columnheader'>Permissions</span>
					<span role='columnheader'>Date</span>
					<span role='columnheader' className='size'>
						Size
					</span>
				</div>
				<div ref={scrollRef} className='tree-body' role='rowgroup'>
					<div
						className='tree-canvas'
						role='presentation'
						style={{ height: virtualizer.getTotalSize() }}
					>
						{virtualItems.map((item) => {
							const row = rows[item.index]
							if (!row) return null
							const top = item.start
							if (row.type === 'entry') {
								return (
									<TreeRow
										key={item.key}
										id={rowId(item.index)}
										row={row}
										top={top}
										query={search}
										selected={selection.paths.has(row.path)}
										isLead={row.path === selection.lead}
										dropHere={drop?.dir === row.path}
										onMouseDown={(e) =>
											onRowMouseDown(row, e)
										}
										onToggle={() => tree.toggle(row.path)}
										onActivate={() => activate(row)}
									/>
								)
							}
							if (row.type === 'create') {
								return (
									<div
										key={item.key}
										className='tree-row create'
										role='row'
										data-dir={row.dir}
										style={{
											transform: `translateY(${top}px)`,
										}}
									>
										<span
											role='gridcell'
											className='tree-cell name'
											style={{
												paddingLeft:
													row.depth * INDENT_PX + 24,
											}}
										>
											<Icon
												name={
													row.kind === 'dir'
														? 'folderPlus'
														: 'filePlus'
												}
											/>
											<NameInput
												kind={row.kind}
												onDone={(name) => {
													if (name === null)
														cancelCreate()
													else
														create(
															row.dir,
															row.kind,
															name,
														)
												}}
											/>
										</span>
									</div>
								)
							}
							return (
								<div
									key={item.key}
									className={`tree-row note ${row.tone}`}
									role='row'
									data-dir={row.dir}
									style={{
										transform: `translateY(${top}px)`,
									}}
								>
									<span
										role='gridcell'
										className='tree-note'
										title={row.text}
										style={{
											paddingLeft:
												row.depth * INDENT_PX + 24,
										}}
									>
										{row.tone === 'denied' ? (
											<DeniedNote
												help={deniedHelp(row.dir)}
												onJump={goTo}
											/>
										) : (
											row.text
										)}
									</span>
								</div>
							)
						})}
					</div>
				</div>
				{search !== null && (
					<div className={`tree-search${searchMiss ? ' miss' : ''}`}>
						Search for: <strong>{search}</strong>
					</div>
				)}
				{drop && (
					<div className='tree-drop'>
						{drop.dir === null
							? 'Drop the files on a folder to upload them'
							: `Drop to upload into ${drop.dir}`}
					</div>
				)}
			</div>
			<StatusLine status={status} />
			{menu && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					label={
						menu.empty
							? 'Device files'
							: lead && selectedRows.length <= 1
								? `Actions for ${lead.entry.name}`
								: `Actions for ${count(selectedRows.length, 'item')}`
					}
					items={menu.empty ? emptyMenu() : rowMenu()}
					onClose={closeMenu}
				/>
			)}
		</div>
	)
}

interface TreeRowProps {
	id: string
	row: EntryRow
	top: number
	query: string | null
	selected: boolean
	isLead: boolean
	dropHere: boolean
	onMouseDown: (e: ReactMouseEvent) => void
	onToggle: () => void
	onActivate: () => void
}

const TreeRow = ({
	id,
	row,
	top,
	query,
	selected,
	isLead,
	dropHere,
	onMouseDown,
	onToggle,
	onActivate,
}: TreeRowProps): JSX.Element => {
	const { entry } = row
	const classes = [
		'tree-row',
		'entry',
		selected ? 'selected' : '',
		isLead ? 'lead' : '',
		dropHere ? 'drop-target' : '',
	]
	return (
		<div
			id={id}
			className={classes.filter(Boolean).join(' ')}
			role='row'
			aria-level={row.depth + 1}
			aria-expanded={row.expandable ? row.open : undefined}
			aria-selected={selected}
			data-path={row.path}
			data-dir={row.expandable ? row.path : row.parent}
			style={{ transform: `translateY(${top}px)` }}
			onMouseDown={onMouseDown}
			onDoubleClick={onActivate}
		>
			<span
				role='gridcell'
				className='tree-cell name'
				style={{ paddingLeft: row.depth * INDENT_PX + 4 }}
			>
				{row.expandable ? (
					<span
						className='tree-toggle'
						aria-hidden='true'
						onClick={onToggle}
						onDoubleClick={(e) => e.stopPropagation()}
					>
						<Icon
							name={row.open ? 'chevronDown' : 'chevronRight'}
							size={14}
						/>
					</span>
				) : (
					<span className='tree-toggle' aria-hidden='true' />
				)}
				<FileIcon row={row} />
				<span className='file-name'>
					<Highlight text={entry.name} query={query} />
				</span>
				{entry.linkTarget !== null && (
					<span className='link-target'>→ {entry.linkTarget}</span>
				)}
			</span>
			<span role='gridcell' className='tree-cell mode'>
				{entry.mode}
			</span>
			<span role='gridcell' className='tree-cell date'>
				{entry.modified > 0 ? formatTime(entry.modified) : ''}
			</span>
			<span role='gridcell' className='tree-cell size'>
				{entry.kind === 'file' ? formatSize(entry.size) : ''}
			</span>
		</div>
	)
}

interface FileIconProps {
	row: EntryRow
}

const FileIcon = ({ row }: FileIconProps): JSX.Element => {
	const { entry } = row
	const special = entry.kind === 'other' || entry.linkKind === 'other'
	const name: IconName = row.expandable
		? row.open
			? 'folderOpen'
			: 'folder'
		: special
			? 'special'
			: 'file'
	return (
		<span className={`file-icon${row.expandable ? ' folder' : ''}`}>
			<Icon name={name} />
			{entry.kind === 'link' && (
				<span className='link-badge'>
					<Icon name='linkArrow' size={10} />
				</span>
			)}
		</span>
	)
}

interface HighlightProps {
	text: string
	query: string | null
}

const Highlight = ({ text, query }: HighlightProps): JSX.Element => {
	const lower = text.toLowerCase()
	const start =
		query && lower.length === text.length
			? lower.indexOf(query.toLowerCase())
			: -1
	if (!query || start < 0) return <>{text}</>
	const end = start + query.length
	return (
		<>
			{text.slice(0, start)}
			<mark>{text.slice(start, end)}</mark>
			{text.slice(end)}
		</>
	)
}

interface DeniedNoteProps {
	help: DeniedHelp
	onJump: (path: string) => void
}

const DeniedNote = ({ help, onJump }: DeniedNoteProps): JSX.Element => {
	const { hint, jump } = help
	return (
		<>
			Android doesn't let adb open this folder. {hint}
			{jump !== null && (
				<button className='link' onClick={() => onJump(jump)}>
					Go to {jump}
				</button>
			)}
		</>
	)
}

interface PathInputProps {
	path: string
	onSubmit: (path: string) => void
}

const PathInput = ({ path, onSubmit }: PathInputProps): JSX.Element => {
	const [value, setValue] = useState(path)
	return (
		<input
			className='path-input'
			aria-label='Device path'
			title='Type a device path and press Enter to show it in the tree'
			placeholder='/sdcard/Download'
			spellCheck={false}
			value={value}
			onChange={(e) => setValue(e.target.value)}
			onKeyDown={(e) => {
				if (e.key === 'Enter') onSubmit(value)
				if (e.key === 'Escape') setValue(path)
			}}
		/>
	)
}

interface NameInputProps {
	kind: CreateKind
	onDone: (name: string | null) => void
}

const NameInput = ({ kind, onDone }: NameInputProps): JSX.Element => {
	const [value, setValue] = useState('')
	const finished = useRef(false)
	const noun = kind === 'dir' ? 'folder' : 'file'
	const finish = (name: string | null): void => {
		if (finished.current) return
		finished.current = true
		const clean = name?.trim() ?? ''
		onDone(isValidName(clean) ? clean : null)
	}
	return (
		<input
			aria-label={`New ${noun} name`}
			autoFocus
			spellCheck={false}
			placeholder={`New ${noun} name, Enter to create, Escape to cancel`}
			value={value}
			onChange={(e) => setValue(e.target.value)}
			onKeyDown={(e) => {
				if (e.key === 'Enter') finish(value)
				if (e.key === 'Escape') finish(null)
			}}
			onBlur={() => finish(null)}
		/>
	)
}

interface AppDataPickerProps {
	serial: string
	onOpen: (pkg: string) => void
}

const AppDataPicker = ({ serial, onOpen }: AppDataPickerProps): JSX.Element => {
	const [value, setValue] = useState('')
	const [packages, setPackages] = useState<string[] | null>(null)
	const listId = `packages-${serial}`

	const loadPackages = (): void => {
		if (packages !== null) return
		setPackages([])
		listPackages(serial)
			.then(setPackages)
			.catch((e: unknown) => {
				setPackages(null)
				void warn(
					`file explorer: listing packages failed: ${String(e)}`,
				)
			})
	}
	const submit = (): void => {
		const pkg = value.trim()
		if (pkg) onOpen(pkg)
	}

	return (
		<span className='app-data'>
			<input
				list={listId}
				aria-label='App package'
				placeholder='App data: package'
				spellCheck={false}
				value={value}
				onFocus={loadPackages}
				onChange={(e) => setValue(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === 'Enter') submit()
				}}
			/>
			<datalist id={listId}>
				{packages?.map((pkg) => <option key={pkg} value={pkg} />)}
			</datalist>
			<button disabled={!value.trim()} onClick={submit}>
				Show app data
			</button>
		</span>
	)
}

interface StatusLineProps {
	status: Status | null
}

const StatusLine = ({ status }: StatusLineProps): JSX.Element => {
	if (!status) {
		return (
			<div className='explorer-status muted'>
				Double-click a folder to expand it, or a file to open it on this
				PC. Right-click for Save As, Upload, New and Delete. Drop files
				on a folder to upload them.
			</div>
		)
	}
	if (status.kind === 'file') {
		const { localPath } = status
		return (
			<div className='explorer-status ok'>
				{status.text} <code>{localPath}</code>
				<button
					className='link'
					onClick={() => {
						revealFile(localPath).catch((e: unknown) => {
							void warn(
								`file explorer: reveal failed: ${String(e)}`,
							)
						})
					}}
				>
					Show in folder
				</button>
				{status.warning !== null && (
					<span className='warn'>{status.warning}</span>
				)}
			</div>
		)
	}
	const tone =
		status.kind === 'error' ? 'err' : status.kind === 'busy' ? 'muted' : ''
	return <div className={`explorer-status ${tone}`}>{status.text}</div>
}
