import './ContextMenu.css'

import {
	type JSX,
	type KeyboardEvent as ReactKeyboardEvent,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
} from 'react'
import { createPortal } from 'react-dom'

import { Icon, type IconName } from './Icon'

export interface MenuItem {
	label: string
	icon?: IconName
	shortcut?: string
	hint?: string
	disabled?: boolean
	danger?: boolean
	onSelect: () => void
}

export type MenuEntry = MenuItem | 'separator'

const EDGE_PX = 4

interface ContextMenuProps {
	x: number
	y: number
	label: string
	items: MenuEntry[]
	anchorRef?: RefObject<HTMLElement | null>
	onClose: () => void
}

export const ContextMenu = ({
	x,
	y,
	label,
	items,
	anchorRef,
	onClose,
}: ContextMenuProps): JSX.Element => {
	const ref = useRef<HTMLDivElement>(null)
	const onCloseRef = useRef(onClose)

	useEffect(() => {
		onCloseRef.current = onClose
	})

	useLayoutEffect(() => {
		const menu = ref.current
		if (!menu) return
		const box = menu.getBoundingClientRect()
		const left = Math.max(
			EDGE_PX,
			Math.min(x, window.innerWidth - box.width - EDGE_PX),
		)
		const top =
			y + box.height > window.innerHeight - EDGE_PX
				? Math.max(EDGE_PX, y - box.height)
				: y
		menu.style.left = `${left}px`
		menu.style.top = `${top}px`
		menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
	}, [x, y])

	useEffect(() => {
		const close = (): void => onCloseRef.current()
		const onPointerDown = (e: PointerEvent): void => {
			if (
				e.target instanceof Node &&
				(ref.current?.contains(e.target) ||
					anchorRef?.current?.contains(e.target))
			)
				return
			close()
		}
		const onScroll = (e: Event): void => {
			const target = e.target
			if (target instanceof Node) {
				if (ref.current?.contains(target)) return
				// Only scrolls that move the anchor detach the menu; logcat scrolls on every batch.
				const anchor = anchorRef?.current
				if (anchor && !target.contains(anchor)) return
			}
			close()
		}
		window.addEventListener('pointerdown', onPointerDown, true)
		window.addEventListener('scroll', onScroll, true)
		window.addEventListener('blur', close)
		window.addEventListener('resize', close)
		return (): void => {
			window.removeEventListener('pointerdown', onPointerDown, true)
			window.removeEventListener('scroll', onScroll, true)
			window.removeEventListener('blur', close)
			window.removeEventListener('resize', close)
		}
	}, [anchorRef])

	const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
		const buttons = Array.from(
			ref.current?.querySelectorAll<HTMLButtonElement>(
				'button:not(:disabled)',
			) ?? [],
		)
		const at = buttons.findIndex((b) => b === document.activeElement)
		if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
			e.preventDefault()
			const step = e.key === 'ArrowDown' ? 1 : -1
			buttons[(at + step + buttons.length) % buttons.length]?.focus()
		} else if (e.key === 'Home' || e.key === 'End') {
			e.preventDefault()
			buttons[e.key === 'Home' ? 0 : buttons.length - 1]?.focus()
		} else if (e.key === 'Escape' || e.key === 'Tab') {
			e.preventDefault()
			e.stopPropagation()
			onClose()
			anchorRef?.current?.focus()
		}
	}

	return createPortal(
		<div
			ref={ref}
			className='context-menu'
			role='menu'
			aria-label={label}
			style={{ left: x, top: y }}
			onKeyDown={onKeyDown}
			onContextMenu={(e) => {
				e.preventDefault()
				e.stopPropagation()
			}}
		>
			{items.map((entry, i) =>
				entry === 'separator' ? (
					<div
						key={`separator-${i}`}
						className='menu-separator'
						role='separator'
					/>
				) : (
					<button
						key={entry.label}
						role='menuitem'
						className={entry.danger ? 'danger' : undefined}
						disabled={entry.disabled}
						title={entry.hint}
						onClick={() => {
							onClose()
							anchorRef?.current?.focus()
							entry.onSelect()
						}}
					>
						<span className='menu-icon'>
							{entry.icon && <Icon name={entry.icon} />}
						</span>
						<span className='menu-label'>{entry.label}</span>
						{entry.shortcut && <kbd>{entry.shortcut}</kbd>}
					</button>
				),
			)}
		</div>,
		document.body,
	)
}
