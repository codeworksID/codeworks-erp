/**
 * Unit tests for the production SMTP transport (plan e-invoicing, TODO 8).
 *
 * No network: mappings are checked directly, message shaping goes through
 * nodemailer's stream transport, and the 30-second deadline uses fake timers.
 */
import nodemailer from 'nodemailer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSmtpTransport, messageOptions, smtpOptions } from '../src/main/mail/smtp'
import type { OutgoingMail } from '../src/main/mail/transport'

function sampleMail(overrides: Partial<OutgoingMail> = {}): OutgoingMail {
  return {
    host: 'smtp.example.test',
    port: 587,
    security: 'starttls',
    username: null,
    password: null,
    fromAddress: 'billing@example.test',
    fromName: null,
    replyTo: null,
    to: ['customer@example.test'],
    cc: [],
    subject: 'Hello',
    text: 'Hello there',
    attachments: [],
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('smtpOptions', () => {
  it('maps ssl to implicit TLS', () => {
    const options = smtpOptions(sampleMail({ security: 'ssl' }))
    expect(options.secure).toBe(true)
    expect(options.requireTLS).toBe(false)
    expect(options.ignoreTLS).toBe(false)
    expect(options).not.toHaveProperty('tls')
  })

  it('maps starttls to required TLS', () => {
    const options = smtpOptions(sampleMail({ security: 'starttls' }))
    expect(options.secure).toBe(false)
    expect(options.requireTLS).toBe(true)
    expect(options.ignoreTLS).toBe(false)
    expect(options).not.toHaveProperty('tls')
  })

  it('maps none to ignored TLS', () => {
    const options = smtpOptions(sampleMail({ security: 'none' }))
    expect(options.secure).toBe(false)
    expect(options.requireTLS).toBe(false)
    expect(options.ignoreTLS).toBe(true)
    expect(options).not.toHaveProperty('tls')
  })

  it('sets the 30 s timeouts', () => {
    const options = smtpOptions(sampleMail())
    expect(options.connectionTimeout).toBe(30_000)
    expect(options.greetingTimeout).toBe(30_000)
    expect(options.socketTimeout).toBe(30_000)
  })

  it('sets auth only when a username is present', () => {
    expect(smtpOptions(sampleMail({ username: null, password: null })).auth).toBeUndefined()
    expect(smtpOptions(sampleMail({ username: 'mailer', password: null })).auth).toEqual({
      user: 'mailer',
      pass: '',
    })
    expect(smtpOptions(sampleMail({ username: 'mailer', password: 'secret' })).auth).toEqual({
      user: 'mailer',
      pass: 'secret',
    })
  })
})

describe('messageOptions', () => {
  it('uses a bare from address when no name is set', () => {
    const options = messageOptions(sampleMail())
    expect(options.from).toBe('billing@example.test')
    expect(options.to).toEqual(['customer@example.test'])
    expect(options.cc).toEqual([])
    expect(options.replyTo).toBeUndefined()
    expect(options.subject).toBe('Hello')
    expect(options.text).toBe('Hello there')
    expect(options.attachments).toEqual([])
  })

  it('shapes the from name, reply-to and attachments', () => {
    const content = Buffer.from('%PDF-1.4 test', 'utf8')
    const options = messageOptions(
      sampleMail({
        fromName: 'CodeWorks Billing',
        replyTo: 'support@example.test',
        to: ['a@example.test'],
        cc: ['b@example.test'],
        attachments: [{ filename: 'invoice.pdf', contentType: 'application/pdf', content }],
      })
    )
    expect(options.from).toEqual({ name: 'CodeWorks Billing', address: 'billing@example.test' })
    expect(options.replyTo).toBe('support@example.test')
    expect(options.to).toEqual(['a@example.test'])
    expect(options.cc).toEqual(['b@example.test'])
    expect(options.attachments).toEqual([
      { filename: 'invoice.pdf', content, contentType: 'application/pdf' },
    ])
  })
})

describe('message sending', () => {
  it('builds a message with Subject and attachment through the stream transport', async () => {
    const stream = nodemailer.createTransport({ streamTransport: true, buffer: true })
    const info = await stream.sendMail(
      messageOptions(
        sampleMail({
          attachments: [
            {
              filename: 'invoice-017.pdf',
              contentType: 'application/pdf',
              content: Buffer.from('%PDF-1.4 invoice', 'utf8'),
            },
          ],
        })
      )
    )
    const raw = Buffer.isBuffer(info.message) ? info.message.toString('utf8') : String(info.message)
    expect(raw).toContain('Subject: Hello')
    expect(raw).toContain('invoice-017.pdf')
  })

  it('rejects with the timeout message and closes the transport after 30 s', async () => {
    vi.useFakeTimers()
    const close = vi.fn()
    const neverFactory = (() => ({
      sendMail: () => new Promise(() => {}),
      close,
    })) as unknown as typeof nodemailer.createTransport
    const transport = createSmtpTransport(neverFactory)

    const pending = transport(sampleMail())
    const rejection = expect(pending).rejects.toThrow(
      'timeout: the mail server did not finish within 30 s'
    )
    await vi.advanceTimersByTimeAsync(30_000)
    await rejection
    expect(close).toHaveBeenCalled()
  })
})
