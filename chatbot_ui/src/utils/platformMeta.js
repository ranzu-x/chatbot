export function getPlatformMeta(platform) {
  const p = (platform || 'WEBCHAT').toUpperCase();
  switch (p) {
    case 'WHATSAPP':
      return { label: 'WhatsApp', color: 'var(--channel-whatsapp)', defaultName: 'WhatsApp Channel' };
    case 'FACEBOOK':
      return { label: 'Facebook', color: 'var(--channel-facebook)', defaultName: 'Facebook Channel' };
    case 'INSTAGRAM':
      return { label: 'Instagram', color: 'var(--channel-instagram)', defaultName: 'Instagram Channel' };
    case 'TELEGRAM':
      return { label: 'Telegram', color: 'var(--channel-telegram)', defaultName: 'Telegram Channel' };
    case 'TIKTOK':
      return { label: 'TikTok', color: 'var(--channel-tiktok)', defaultName: 'TikTok Channel' };
    case 'WEBCHAT':
      return { label: 'Live Webchat', color: 'var(--channel-webchat)', defaultName: 'Live Webchat' };
    default:
      return { label: platform || 'Channel', color: '#64748B', defaultName: `${platform} Channel` };
  }
}
