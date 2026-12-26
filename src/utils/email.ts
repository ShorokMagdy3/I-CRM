import nodemailer, { type Transporter } from 'nodemailer'
import path from 'path'
import fs from 'fs'
import type { User } from '../../generated/prisma/index.js';
import env from '../env.js';
import { renderFile } from 'ejs'
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let sharedTransporter: Transporter | null = null;

export function getSharedTransporter(): Transporter {
    if (!sharedTransporter) {
        sharedTransporter = nodemailer.createTransport({
            pool: true,
            maxConnections: 5,
            maxMessages: 100,
            host: "smtp.hostinger.com",
            port: 465,
            secure: true,
            auth: {
                user: env.HOSTINGER_EMAIL,
                pass: env.HOSTINGER_PASSWORD
            }
        });
    }
    return sharedTransporter;
}

export class Email {
    public url?: string | undefined;
    public openInAppUrl?: string | undefined;
    public appDownloadUrl?: string | undefined;
    public androidAppUrl?: string | undefined;
    public iosAppUrl?: string | undefined;
    public code?: string | undefined
    public role?: string | undefined
    public to: string
    public from: string
    public firstName: string | undefined

    constructor(
        user: Pick<User, 'email' | 'name'>,
        options: {
            url?: string;
            openInAppUrl?: string;
            appDownloadUrl?: string;
            androidAppUrl?: string;
            iosAppUrl?: string;
            code?: string;
            role?: string;
        },
    ) {
        this.to = user.email
        // Clean display name in case EMAIL_FROM contains an email address in angle brackets (e.g., "CRM <email>")
        const senderName = env.EMAIL_FROM.replace(/<[^>]*>/g, '').trim();
        this.from = senderName ? `"${senderName}" <${env.HOSTINGER_EMAIL}>` : env.HOSTINGER_EMAIL;
        this.url = options.url
        this.openInAppUrl = options.openInAppUrl
        this.appDownloadUrl = options.appDownloadUrl
        this.androidAppUrl = options.androidAppUrl
        this.iosAppUrl = options.iosAppUrl
        this.code = options.code
        this.role = options.role
        this.firstName = user.name?.split(' ')[0]
    }

    // Reuse pooled nodemailer transporter for Hostinger SMTP
    newTransport() {
        return getSharedTransporter();
    }

    private getTemplatePath(template: string): string {
        const srcPath = path.join(process.cwd(), 'src/views/emails', `${template}.ejs`);
        if (fs.existsSync(srcPath)) return srcPath;

        return path.join(__dirname, '../views/emails', `${template}.ejs`);
    }

    private getLogoPath(): string | null {
        const candidates = ['logo.png', 'logo.webp', 'logo.jpg', 'logo.jpeg'];
        const dirs = [
            path.join(process.cwd(), 'src/views/emails/assets'),
            path.join(__dirname, '../views/emails/assets'),
        ];

        for (const dir of dirs) {
            for (const filename of candidates) {
                const fullPath = path.join(dir, filename);
                if (fs.existsSync(fullPath)) return fullPath;
            }
        }
        return null;
    }

    private getLogoUrl(): string | null {
        const configuredLogoUrl = env.EMAIL_LOGO_URL?.trim();
        if (configuredLogoUrl) return configuredLogoUrl;

        const logoPath = this.getLogoPath();
        if (!logoPath) return null;

        const baseUrl = (env.BACKEND_URL?.trim() || 'https://api.ichatey.com').replace(/\/+$/, '');
        return `${baseUrl}/email-assets/${encodeURIComponent(path.basename(logoPath))}`;
    }

    async send(template: string, subject: string) {
        const templatePath = this.getTemplatePath(template);
        const logoSrc = this.getLogoUrl();

        const html = await renderFile(
            templatePath,
            {
                firstName: this.firstName,
                url: this.url,
                openInAppUrl: this.openInAppUrl,
                appDownloadUrl: this.appDownloadUrl ?? (env.APP_DOWNLOAD_URL?.trim() || undefined),
                androidAppUrl: this.androidAppUrl ?? (env.ANDROID_APP_URL?.trim() || undefined),
                iosAppUrl: this.iosAppUrl ?? (env.IOS_APP_URL?.trim() || undefined),
                logoSrc,
                code: this.code,
                subject: subject,
                role: this.role,
                expiryMinutes: '10m'
            }
        );
        const mailOptions = {
            from: this.from,
            to: this.to,
            subject: subject,
            html,
        };

        try {
            await this.newTransport().sendMail(mailOptions);
        } catch (error) {
            console.error('[Email Service Error]', error);
            throw new Error(`Failed to send email: ${error}`);
        }
    }

    async sendInvitation(){
        await this.send('invitation', "You're invited to join I-Backend (valid for 24 hours)")
    }
    async sendPasswordReset(){
        await this.send('resetPassword', 'Your password reset code (valid for 15 minutes)')
    }


    async sendChangeRole(){
        await this.send('changeRole', `your role changed to ${this.role}`)
    }
}
