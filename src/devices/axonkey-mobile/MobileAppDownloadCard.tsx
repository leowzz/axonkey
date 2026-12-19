import { ExternalLink, Smartphone } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { openExternalUrl } from '../../openExternalUrl'
import './MobileAppDownloadCard.css'

export const MOBILE_LATEST_RELEASE_URL = 'https://github.com/timeStarry/axonkey-mobile/releases/latest'

type MobileAppDownloadCardProps = {
  native: boolean
  variant?: 'default' | 'compact'
  title?: string
  description?: string
}

export function MobileAppDownloadCard({
  native,
  variant = 'default',
  title = variant === 'compact' ? '还没安装手机端？' : '下载 Axonkey Mobile（Android）',
  description = '手机扫码打开最新 Release 页面下载 APK',
}: MobileAppDownloadCardProps) {
  const qrSize = variant === 'compact' ? 76 : 96

  return (
    <div
      className={`mobile-download-card${variant === 'compact' ? ' is-compact' : ''}`}
      role="region"
      aria-label="Axonkey Mobile 手机端下载"
    >
      <div className="mobile-download-qr" role="img" aria-label="Axonkey Mobile 最新版下载二维码">
        <QRCodeSVG
          value={MOBILE_LATEST_RELEASE_URL}
          size={qrSize}
          level="M"
          bgColor="#ffffff"
          fgColor="#111318"
          includeMargin
        />
      </div>
      <div className="mobile-download-copy">
        <div className="mobile-download-head">
          <Smartphone size={14} aria-hidden="true" />
          <strong>{title}</strong>
        </div>
        <p className="mobile-download-desc">{description}</p>
        <a
          href={MOBILE_LATEST_RELEASE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="mobile-download-link"
          onClick={event => {
            void openExternalUrl(MOBILE_LATEST_RELEASE_URL, { native, event })
          }}
        >
          <span>打开发布页</span>
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      </div>
    </div>
  )
}
