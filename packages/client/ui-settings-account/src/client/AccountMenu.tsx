/** Sidebar settings entry that keeps the account notification lifecycle mounted. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Toast, IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AccountSectionInjected } from './AccountSection.tsx'
import { SignInDialog } from './SignInDialog.tsx'
import type {} from './account-ui.ts'
import css from './AccountMenu.module.css'

/** Account launcher composed by the settings shell. */
export type AccountMenuProps = PropsRuntime<'settings.launcher'> & PropsLocale<'settings.account'> & InjectFace<AccountSectionInjected>

/** The launcher reads the profile once per Settings open; the sign-in flow still lives here.
 * @param props - sidebar geometry, settings navigation and account operations.
 * @returns the settings entry, plus the sign-in dialog while the Host asks for a login.
 */
export function AccountMenu({
  subscribeSessionExpired, subscribeModelSignInRequired, wide, settingsShortcut, openSettings, openOnboarding, settingsOpen,
  useAccount, useTheme, refreshAccount, showLogin, start, cancel, t,
}: AccountMenuProps) {
  // The launcher outlives the panel, so a false-to-true edge is one Settings entry:
  // re-renders, section switches and tab switches inside one open must not read again.
  const settingsWasOpen = useRef(false)
  useEffect(() => {
    if (settingsOpen && !settingsWasOpen.current) void refreshAccount()
    settingsWasOpen.current = settingsOpen
  }, [refreshAccount, settingsOpen])
  const account = useAccount(state => state)
  const colorScheme = useTheme(snapshot => snapshot.active.colorScheme)
  const signedIn = account.view?.status === 'credential-stored'
  const [signInNotice, setSignInNotice] = useState(0)
  useEffect(() => subscribeModelSignInRequired?.(() => { setSignInNotice(value => value + 1) }), [subscribeModelSignInRequired])
  const [expiryNotice, setExpiryNotice] = useState(false)
  useEffect(() => subscribeSessionExpired?.(() => { setExpiryNotice(true) }), [subscribeSessionExpired])
  const dismissSignInNotice = useCallback((): void => { setSignInNotice(0) }, [])
  const dismissExpiryNotice = useCallback((): void => { setExpiryNotice(false) }, [])
  const openSettingsEntry = useCallback((): void => { openSettings() }, [openSettings])
  const closeSignIn = useCallback((): void => { showLogin(false) }, [showLogin])
  const signInWithApiKey = useCallback((): void => {
    showLogin(false)
    openOnboarding('deepseek-official')
  }, [openOnboarding, showLogin])
  return <div className={css.root} data-inset={signedIn && wide}>
    {signInNotice > 0 && <Toast key={signInNotice} text={t('modelSignInRequired')} onDone={dismissSignInNotice} />}
    {expiryNotice && <Toast text={t('sessionExpired')} onDone={dismissExpiryNotice} />}
    {/* The trigger is a Settings entry: one click opens the dialog, no menu. */}
    <button
      type="button"
      className={css.trigger}
      data-collapsed={!wide}
      data-dshsn-settings
      aria-label={t('settings')}
      aria-haspopup="dialog"
      aria-expanded={settingsOpen}
      aria-keyshortcuts={settingsShortcut?.aria}
      onClick={openSettingsEntry}
    >
      <IconSettingsOutlineRegular size={wide ? 16 : 18} />
    </button>
    {account.loginVisible && !account.onboarding && <SignInDialog account={account} colorScheme={colorScheme}
      start={start} cancel={cancel} t={t}
      close={closeSignIn} useApiKey={signInWithApiKey} />}
  </div>
}
