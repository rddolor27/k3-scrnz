import type { ControlMessage } from '../lib/control'
import { KEYCODE, META } from './keycodes'

export const metaState = (e: KeyboardEvent): number => {
	let meta = 0
	if (e.shiftKey) meta |= META.SHIFT_ON | META.SHIFT_LEFT_ON
	if (e.ctrlKey) meta |= META.CTRL_ON | META.CTRL_LEFT_ON
	if (e.altKey) meta |= META.ALT_ON | META.ALT_LEFT_ON
	if (e.metaKey) meta |= META.META_ON | META.META_LEFT_ON
	if (e.getModifierState('CapsLock')) meta |= META.CAPS_LOCK_ON
	if (e.getModifierState('NumLock')) meta |= META.NUM_LOCK_ON
	return meta
}

// Windows owns Alt and Win (Alt+Tab, Start, Win+Shift+S): neither they nor keys pressed with them reach the device, where they trigger shortcuts such as the on-screen keyboard.
const HOST_MODIFIERS: ReadonlySet<string> = new Set([
	'AltLeft',
	'AltRight',
	'MetaLeft',
	'MetaRight',
])

export type KeyAction =
	| { kind: 'send'; message: ControlMessage }
	| { kind: 'paste' }
	| { kind: 'swallow' }
	| { kind: 'ignore' }

export const mapKey = (
	e: KeyboardEvent,
	action: 0 | 1,
	repeat: number,
): KeyAction => {
	// An IME's composing keydowns report keyCode 229; never forward them.
	if (e.isComposing || e.keyCode === 229) return { kind: 'ignore' }
	const altGr = e.getModifierState('AltGraph')
	if (HOST_MODIFIERS.has(e.code) || ((e.altKey || e.metaKey) && !altGr)) {
		return { kind: 'swallow' }
	}
	if (action === 0 && e.ctrlKey && !e.altKey && e.code === 'KeyV') {
		return { kind: 'paste' }
	}
	const keycode = KEYCODE[e.code]
	const command = e.ctrlKey && !altGr
	const letterOrSpace = /^Key[A-Z]$/.test(e.code) || e.code === 'Space'
	const printable = [...e.key].length === 1
	if (
		keycode !== undefined &&
		(command || (letterOrSpace && !altGr) || !printable)
	) {
		return {
			kind: 'send',
			message: { t: 'key', action, keycode, repeat, meta: metaState(e) },
		}
	}
	if (action === 0 && printable) {
		return {
			kind: 'send',
			message: /^[\x20-\x7e]$/.test(e.key)
				? { t: 'text', text: e.key }
				: { t: 'setClipboard', text: e.key, paste: true },
		}
	}
	return { kind: 'ignore' }
}
