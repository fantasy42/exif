import type {
  CborValue,
  CertificateInfo,
  Limits,
  ResourceInfo,
} from '../../core/contracts/model.ts';
import type {LimitBudget} from '../../core/primitives/limits.ts';
import type {DecodedCbor} from '../cbor/index.ts';
import type {CoseSign1, JumbfBox} from '../jumbf/index.ts';

export const MANIFEST_TYPE_NAMES = new Set(['c2ma', 'c2um', 'c2cm', 'c2md']);
export const REFERENCE_FIELDS = new Set([
  'activeManifest',
  'c2pa_manifest',
  'claimSignature',
  'thumbnail',
  'data',
  'relatedAssertions',
]);

export interface C2paReadState {
  manifestCount: number;
  budget: LimitBudget;
}

export interface C2paStoreInput {
  boxes: ReadonlyArray<JumbfBox>;
  bytes: Uint8Array;
  subject: string;
  scope: string;
  limits: Limits;
  state: C2paReadState;
}

export interface EmbeddedFile {
  mediaType?: string;
  fileName?: string;
  bytes: Uint8Array;
}

export interface AssertionRecord {
  label: string;
  box: JumbfBox;
  contentKind: 'cbor' | 'json' | 'embedded-file' | 'raw';
  rawBytes?: Uint8Array;
  decoded?: DecodedCbor;
  decodedJson?: CborValue;
  embedded?: EmbeddedFile;
  resource?: ResourceInfo;
}

export interface SignatureRecord {
  bytes: Uint8Array;
  cose?: CoseSign1;
  rawData: unknown;
  decoded?: CborValue;
  certificates: Array<CertificateInfo>;
  signer?: string;
}

export interface ManifestRecord {
  index: number;
  box: JumbfBox;
  label: string;
  uuidName: string;
  active: boolean;
  claimBox?: JumbfBox;
  claimLabel?: string;
  claimBytes?: Uint8Array;
  claimDecoded?: DecodedCbor;
  assertionBox?: JumbfBox;
  assertions: Array<AssertionRecord>;
  signatureBox?: JumbfBox;
  signatureLabel?: string;
  signature?: SignatureRecord;
  signer?: string;
}

export interface ReferenceResolution {
  availability: 'available' | 'unavailable';
  reason?: 'absent' | 'remote' | 'redacted' | 'malformed' | 'ambiguous';
  kind?: 'manifest' | 'assertion' | 'claim' | 'signature' | 'assertion-store';
  manifest?: string;
  assertion?: string;
}

export interface ResolutionContext {
  storeLabel: string;
  manifests: Map<string, Array<ManifestRecord>>;
  redacted: Set<string>;
}

export interface ParsedReferenceUrl {
  key: string;
  manifestLabel: string;
  rest: Array<string>;
}
