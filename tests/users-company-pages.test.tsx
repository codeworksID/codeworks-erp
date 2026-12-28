/**
 * UsersPage + CompanyProfilePage (R-Masters settings screens).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastRoot } from '../src/renderer/components/ui/toast'
import { LocaleProvider } from '../src/renderer/i18n/LocaleProvider'
import {
  CompanyProfilePage,
  validateCompanyProfile,
} from '../src/renderer/pages/settings/CompanyProfilePage'
import { UsersPage, userErrorMessage } from '../src/renderer/pages/settings/UsersPage'
import { RouteProvider } from '../src/renderer/router'

type W = { api?: Record<string, unknown> }
const setApi = (api: Record<string, unknown>) => {
  ;(window as unknown as W).api = api
}
afterEach(() => {
  delete (window as unknown as W).api
  vi.restoreAllMocks()
})

function wrap(node: ReactNode, locale: 'en' | 'id' = 'en') {
  return render(
    <LocaleProvider initialLocale={locale}>
      <ToastRoot>
        <RouteProvider initialRoute="settings">{node}</RouteProvider>
      </ToastRoot>
    </LocaleProvider>
  )
}

const admin = {
  id: 'u1',
  username: 'admin',
  displayName: 'Admin',
  role: 'admin',
  isActive: true,
  createdAt: 1,
  updatedAt: 1,
  lastLoginAt: 1_790_000_000,
}
const staff = {
  id: 'u2',
  username: 'kasir',
  displayName: null,
  role: 'user',
  isActive: true,
  createdAt: 1,
  updatedAt: 1,
  lastLoginAt: null,
}

describe('UsersPage', () => {
  it('lists users with translated role / status and creates a user', async () => {
    const createUser = vi.fn(async () => ({
      ok: true,
      user: { ...staff, id: 'u3', username: 'gudang' },
    }))
    setApi({ listUsers: vi.fn(async () => ({ ok: true, users: [admin, staff] })), createUser })
    wrap(<UsersPage />, 'id')
    const row = await screen.findByTestId('data-table-row-1')
    expect(within(row).getByText('kasir')).toBeInTheDocument()
    expect(within(row).getByText('Belum pernah')).toBeInTheDocument()
    expect(screen.getAllByText('Administrator').length).toBeGreaterThan(0)

    await userEvent.click(screen.getByTestId('user-new'))
    fireEvent.change(await screen.findByTestId('user-username'), { target: { value: 'gudang' } })
    fireEvent.change(screen.getByTestId('user-password'), { target: { value: 'rahasia123' } })
    fireEvent.change(screen.getByTestId('user-password-confirm'), { target: { value: 'beda' } })
    await userEvent.click(screen.getByTestId('user-save'))
    expect(await screen.findByText('Kata sandi tidak sama.')).toBeInTheDocument()
    expect(createUser).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('user-password-confirm'), {
      target: { value: 'rahasia123' },
    })
    await userEvent.click(screen.getByTestId('user-save'))
    await waitFor(() =>
      expect(createUser).toHaveBeenCalledWith({
        username: 'gudang',
        displayName: null,
        password: 'rahasia123',
        role: 'user',
      })
    )
  })

  it('deactivates after confirmation and maps USERS_LAST_ADMIN', async () => {
    const updateUser = vi.fn(async () => ({
      ok: false,
      code: 'USERS_LAST_ADMIN',
      message: 'last admin',
    }))
    setApi({ listUsers: vi.fn(async () => ({ ok: true, users: [admin, staff] })), updateUser })
    wrap(<UsersPage />)
    await userEvent.click(await screen.findByTestId('user-toggle-u2'))
    await userEvent.click(await screen.findByTestId('user-toggle-confirm-confirm'))
    await waitFor(() => expect(updateUser).toHaveBeenCalledWith({ id: 'u2', isActive: false }))
    expect(
      (await screen.findAllByText('At least one active administrator must remain.')).length
    ).toBeGreaterThan(0)
  })

  it('resets a password', async () => {
    const resetUserPassword = vi.fn(async () => ({ ok: true, user: staff }))
    setApi({ listUsers: vi.fn(async () => ({ ok: true, users: [staff] })), resetUserPassword })
    wrap(<UsersPage />)
    await userEvent.click(await screen.findByTestId('user-reset-u2'))
    fireEvent.change(await screen.findByTestId('user-reset-password'), {
      target: { value: 'baru12345' },
    })
    fireEvent.change(screen.getByTestId('user-reset-confirm'), { target: { value: 'baru12345' } })
    await userEvent.click(screen.getByTestId('user-reset-save'))
    await waitFor(() =>
      expect(resetUserPassword).toHaveBeenCalledWith({ id: 'u2', newPassword: 'baru12345' })
    )
  })

  it('userErrorMessage maps password policy details', () => {
    const t = (k: string) => k
    expect(
      userErrorMessage(t, { code: 'USERS_WEAK_PASSWORD', message: '', detail: 'too_simple' })
    ).toBe('users.err.passwordTooSimple')
    expect(userErrorMessage(t, { code: 'OTHER', message: 'raw' })).toBe('raw')
  })
})

describe('CompanyProfilePage', () => {
  const profile = {
    name: 'PT Contoh',
    address: 'Jl. Merdeka 1',
    phone: '021',
    email: '',
    npwp: '',
    logoDataUrl: null,
  }

  it('loads, validates NPWP / email and saves the profile', async () => {
    const updateCompanyProfile = vi.fn(async (p: unknown) => ({ ok: true, profile: p }))
    setApi({ getCompanyProfile: vi.fn(async () => ({ ok: true, profile })), updateCompanyProfile })
    wrap(<CompanyProfilePage />)
    const name = await screen.findByTestId('company-name')
    await waitFor(() => expect(name).toHaveValue('PT Contoh'))
    expect(screen.getByTestId('company-save')).toBeDisabled()
    fireEvent.change(screen.getByTestId('company-npwp'), { target: { value: '12.345' } })
    fireEvent.change(screen.getByTestId('company-email'), { target: { value: 'bukan-email' } })
    await userEvent.click(screen.getByTestId('company-save'))
    expect(await screen.findByText('NPWP must have 15 or 16 digits.')).toBeInTheDocument()
    expect(screen.getByText('Enter a valid email address.')).toBeInTheDocument()
    expect(updateCompanyProfile).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('company-npwp'), {
      target: { value: '01.234.567.8-901.234' },
    })
    fireEvent.change(screen.getByTestId('company-email'), {
      target: { value: 'info@contoh.co.id' },
    })
    await userEvent.click(screen.getByTestId('company-save'))
    await waitFor(() =>
      expect(updateCompanyProfile).toHaveBeenCalledWith({
        ...profile,
        npwp: '01.234.567.8-901.234',
        nitku: '',
        email: 'info@contoh.co.id',
      })
    )
    expect(screen.getByTestId('company-letterhead-preview')).toHaveTextContent(
      'NPWP: 01.234.567.8-901.234'
    )
  })

  it('validateCompanyProfile requires a name', () => {
    const t = (k: string) => k
    expect(validateCompanyProfile(t, { ...profile, name: ' ' })).toEqual({
      name: 'company.err.nameRequired',
    })
  })
})
