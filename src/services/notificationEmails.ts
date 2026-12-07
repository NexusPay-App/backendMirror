import nodemailer from 'nodemailer';
import config from '../config/env';

/**
 * Account and payment emails that do not carry a verification code.
 * These are best-effort: a delivery failure is logged and never blocks the
 * payment or sign-up that triggered it.
 */
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: config.EMAIL_USER,
    pass: config.EMAIL_APP_PASSWORD,
  },
  // Receipts are best effort; a stalled SMTP connection must not linger.
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 15_000,
});

const APP_URL = (
  process.env.APP_URL ||
  process.env.FRONTEND_URL ||
  'https://nexuspay.app'
).replace(/\/+$/, '');

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function deliver(to: string, subject: string, html: string): Promise<boolean> {
  if (!to || !config.EMAIL_USER || !config.EMAIL_APP_PASSWORD) {
    console.warn(`Email skipped (not configured): ${subject}`);
    return false;
  }
  try {
    await transporter.sendMail({
      from: `"NexusPay" <${config.EMAIL_USER}>`,
      to,
      subject,
      html,
    });
    return true;
  } catch (error) {
    const failure = error as { code?: string; name?: string };
    console.error(
      `Email delivery failed (${subject}):`,
      failure.code || failure.name || 'Error',
    );
    return false;
  }
}

function shell(title: string, body: string): string {
  return `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #0b1b1d;">
      <div style="background: #0795B0; padding: 20px 24px; border-radius: 12px 12px 0 0;">
        <h1 style="margin: 0; color: #ffffff; font-size: 20px;">NexusPay</h1>
      </div>
      <div style="border: 1px solid #e6eef0; border-top: 0; border-radius: 0 0 12px 12px; padding: 24px;">
        <h2 style="margin: 0 0 12px; font-size: 18px;">${escapeHtml(title)}</h2>
        ${body}
      </div>
      <p style="font-size: 12px; color: #6b7c80; text-align: center; margin-top: 16px;">
        NexusPay · This is an automated message, please do not reply.
      </p>
    </div>
  `;
}

export async function sendWelcomeEmail(to: string, name?: string): Promise<boolean> {
  const firstName = escapeHtml(String(name || '').trim().split(/\s+/)[0]);
  const greeting = firstName ? `Hi ${firstName},` : 'Hi there,';
  const html = shell(
    'Welcome to NexusPay',
    `
      <p style="margin: 0 0 12px;">${greeting}</p>
      <p style="margin: 0 0 12px;">
        Your NexusPay account is ready. Your wallet is created with your sign-in,
        so you can send and receive crypto right away.
      </p>
      <ul style="margin: 0 0 20px; padding-left: 20px; color: #33474b;">
        <li style="margin-bottom: 8px;">Send to a phone number, email address or wallet.</li>
        <li style="margin-bottom: 8px;">Receive on EVM, Stellar and Solana networks.</li>
        <li style="margin-bottom: 8px;">Add a password or passkey for payment approvals.</li>
      </ul>
      <p style="margin: 0 0 20px;">
        <a href="${APP_URL}/home" style="display: inline-block; background: #0795B0; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 8px; font-weight: bold;">Open NexusPay</a>
      </p>
      <p style="margin: 0; font-size: 13px; color: #6b7c80;">
        If you did not create this account, contact support immediately.
      </p>
    `,
  );
  return deliver(to, 'Welcome to NexusPay', html);
}

export interface TransactionReceipt {
  to: string;
  name?: string;
  amount: string;
  tokenSymbol: string;
  network: string;
  recipient: string;
  transactionHash?: string;
  explorerUrl?: string;
  networkFee?: string;
  reference?: string;
  date?: Date;
  usdValue?: string;
}

export async function sendTransactionReceiptEmail(
  receipt: TransactionReceipt,
): Promise<boolean> {
  const date = receipt.date || new Date();
  const when = date.toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Africa/Nairobi',
  });
  const row = (label: string, value: string) => `
    <tr>
      <td style="padding: 8px 0; color: #6b7c80; font-size: 13px; vertical-align: top;">${escapeHtml(label)}</td>
      <td style="padding: 8px 0; text-align: right; font-size: 13px; word-break: break-all;">${value}</td>
    </tr>
  `;
  const hash = receipt.transactionHash
    ? receipt.explorerUrl
      ? `<a href="${escapeHtml(receipt.explorerUrl)}" style="color: #0795B0;">${escapeHtml(receipt.transactionHash)}</a>`
      : escapeHtml(receipt.transactionHash)
    : '—';
  const html = shell(
    'Your payment receipt',
    `
      <p style="margin: 0 0 16px;">This confirms your recent NexusPay transfer.</p>
      <div style="background: #f4f9fa; border-radius: 10px; padding: 16px; margin: 0 0 20px;">
        <p style="margin: 0; font-size: 13px; color: #6b7c80;">Amount sent</p>
        <p style="margin: 6px 0 0; font-size: 26px; font-weight: bold;">
          ${escapeHtml(receipt.amount)} ${escapeHtml(receipt.tokenSymbol)}
        </p>
        ${receipt.usdValue ? `<p style="margin: 4px 0 0; font-size: 13px; color: #6b7c80;">≈ ${escapeHtml(receipt.usdValue)}</p>` : ''}
      </div>
      <table style="width: 100%; border-collapse: collapse; border-top: 1px solid #e6eef0; border-bottom: 1px solid #e6eef0;">
        ${row('Network', escapeHtml(receipt.network))}
        ${row('Recipient', escapeHtml(receipt.recipient))}
        ${row('Network fee', escapeHtml(receipt.networkFee || '—'))}
        ${row('Date', escapeHtml(when))}
        ${row('Reference', escapeHtml(receipt.reference || '—'))}
        ${row('Transaction hash', hash)}
      </table>
      <p style="margin: 20px 0 0;">
        <a href="${APP_URL}/transactions" style="display: inline-block; background: #0795B0; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 8px; font-weight: bold;">View transaction history</a>
      </p>
    `,
  );
  return deliver(receipt.to, 'Your NexusPay payment receipt', html);
}
