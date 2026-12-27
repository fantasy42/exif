export const PINNED_TOOLS = {
  exiftool: '13.69',
  sharp: '0.35.6',
  libvips: '8.18.8',
  c2paNode: '0.12.5',
  playwright: '1.66.1',
  pillow: '13.0.0',
  libjpegTurbo: '3.2.0',
  openssl: 'OpenSSL 3.2.2',
} as const;

export const PINNED_RUNTIMES = {
  node: ['22.18.0', '26.15.1'],
  browsers: {
    chrome: ['158.0.8127.107', '159.0.8154.112'],
    msedge: ['158.0.4370.61', '159.0.4402.72'],
    firefox: ['161.0', '162.0.1'],
    webkit: ['26.6', '27.2'],
  },
  geckodriver: '0.37.1',
  playwrightPrevious: '1.63.0',
} as const;
