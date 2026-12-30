import type {XmpProperty, XmpValueNode} from '../../codecs/xmp/index.ts';
import type {
  Diagnostic,
  Entry,
  TypedValue,
} from '../../core/contracts/model.ts';
import type {FieldDefinition} from '../../core/fields/registry.ts';

import {error, warning} from '../../core/contracts/diagnostics.ts';
import {XMP_NAMESPACES} from '../../core/fields/registry.ts';
import {
  codeFromExifNumber,
  codeFromXmpValue,
  parseIsoTemporal,
} from '../../core/values/index.ts';
import {
  apertureFromApex,
  measureFromRational,
  rationalToNumber,
  resolutionFromPixelsPerCentimeter,
  shutterSpeedFromApex,
} from '../../core/values/numeric.ts';
import {
  decodeXmpCoordinate,
  decodeXmpFlashNode,
  parseIntegerText,
  parseRationalText,
} from '../values/index.ts';

export type XmpEntryInfo = {
  property: XmpProperty;
  propertyIndex: number;
  ownEntry?: Entry;
  childEntries: Array<{node: XmpValueNode; entry: Entry}>;
};

export interface XmpFieldContext {
  infos: Array<XmpEntryInfo>;
}

export function xmpKey(property: XmpProperty): string {
  return `${property.name.namespaceUri}|${property.name.localName}`;
}

export function findInfo(
  context: XmpFieldContext,
  namespace: string,
  localName: string
): XmpEntryInfo | undefined {
  return context.infos.find(
    (info) =>
      info.property.name.namespaceUri === namespace &&
      info.property.name.localName === localName
  );
}

export function firstEntry(info: XmpEntryInfo | undefined): Entry | undefined {
  return info?.ownEntry ?? info?.childEntries[0]?.entry;
}

function singleString(
  info: XmpEntryInfo
):
  | {text: string; entryIds: Array<string>}
  | {error: Diagnostic; entryIds: Array<string>} {
  const node = info.property.value;
  if (node.kind === 'simple' || node.kind === 'resource') {
    return {
      text: node.text ?? node.uri ?? '',
      entryIds: firstEntry(info) ? [firstEntry(info)!.id] : [],
    };
  }
  if (node.kind === 'seq' || node.kind === 'bag' || node.kind === 'alt') {
    if (info.childEntries.length === 1) {
      const child = info.childEntries[0]!;
      if (child.node.kind === 'simple' || child.node.kind === 'resource') {
        return {
          text: child.node.text ?? child.node.uri ?? '',
          entryIds: [child.entry.id],
        };
      }
    }
  }
  return {
    error: error(
      'XMP_VALUE_INVALID',
      `${xmpKey(info.property)} is not a single scalar XMP value.`
    ),
    entryIds: firstEntry(info) ? [firstEntry(info)!.id] : [],
  };
}

function parseMeasureText(
  definition: FieldDefinition,
  info: XmpEntryInfo
): {
  value: TypedValue | null;
  state: 'known' | 'invalid' | 'incomplete';
  diagnostics: Array<Diagnostic>;
  entryIds: Array<string>;
} {
  const scalar = singleString(info);
  if ('error' in scalar) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [scalar.error],
      entryIds: [],
    };
  }
  const parsed = parseRationalText(scalar.text);
  if (!parsed.ok) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [parsed.error],
      entryIds: scalar.entryIds,
    };
  }
  const unit = definition.unit!;
  let measure: TypedValue | null;
  if (definition.id === 'exposure.shutterSpeed') {
    if (info.property.name.localName === 'ShutterSpeedValue') {
      measure = shutterSpeedFromApex(parsed.value);
    } else {
      measure = measureFromRational(parsed.value, unit);
    }
  } else if (definition.id === 'exposure.aperture') {
    if (info.property.name.localName === 'ApertureValue') {
      measure = apertureFromApex(parsed.value);
    } else {
      measure = measureFromRational(parsed.value, unit);
    }
  } else {
    measure = measureFromRational(parsed.value, unit);
  }
  if (measure === null) {
    return {
      value: null,
      state: 'invalid',
      diagnostics: [
        error('VALUE_INVALID', `${definition.id} is not a finite measure.`),
      ],
      entryIds: scalar.entryIds,
    };
  }
  return {
    value: measure,
    state: 'known',
    diagnostics: [],
    entryIds: scalar.entryIds,
  };
}

export function decodeXmpOccurrence(
  context: XmpFieldContext,
  definition: FieldDefinition,
  info: XmpEntryInfo
): {
  occurrences: Array<{
    value: TypedValue | null;
    state: 'known' | 'invalid' | 'incomplete';
    diagnostics: Array<Diagnostic>;
    entryIds: Array<string>;
    part?: string;
  }>;
} {
  const node = info.property.value;
  const baseEntryIds = firstEntry(info) ? [firstEntry(info)!.id] : [];
  const invalid = (diagnostic: Diagnostic, entryIds = baseEntryIds) => ({
    occurrences: [
      {
        value: null,
        state: 'invalid' as const,
        diagnostics: [diagnostic],
        entryIds,
      },
    ],
  });
  if (definition.valueKind === 'text') {
    if (node.kind === 'alt') {
      const occurrences = info.childEntries.map((child, itemIndex) => {
        if (child.node.kind !== 'simple') {
          return {
            value: null,
            state: 'invalid' as const,
            diagnostics: [
              error(
                'XMP_VALUE_INVALID',
                'XMP language alternative item is not simple text.'
              ),
            ],
            entryIds: [child.entry.id],
            part: `item:${itemIndex}`,
          };
        }
        return {
          value: {
            kind: 'text' as const,
            text: child.node.text ?? '',
            ...(child.node.lang === undefined ? null : {lang: child.node.lang}),
          },
          state: 'known' as const,
          diagnostics: [],
          entryIds: [child.entry.id],
          part: `item:${itemIndex}`,
        };
      });
      return {occurrences};
    }
    if (node.kind === 'simple') {
      return {
        occurrences: [
          {
            value: {
              kind: 'text',
              text: node.text ?? '',
              ...(node.lang === undefined ? null : {lang: node.lang}),
            },
            state: 'known',
            diagnostics: [],
            entryIds: info.ownEntry ? [info.ownEntry.id] : [],
          },
        ],
      };
    }
    return invalid(
      error(
        'XMP_VALUE_INVALID',
        `${definition.id} XMP property must be text or a language alternative.`
      )
    );
  }
  if (definition.valueKind === 'text-list') {
    if (node.kind === 'simple') {
      return {
        occurrences: [
          {
            value: {
              kind: 'text-list',
              items: [
                {
                  kind: 'text',
                  text: node.text ?? '',
                  ...(node.lang === undefined ? null : {lang: node.lang}),
                },
              ],
            },
            state: 'known',
            diagnostics: [],
            entryIds: info.ownEntry ? [info.ownEntry.id] : [],
          },
        ],
      };
    }
    if (node.kind === 'alt' || node.kind === 'seq' || node.kind === 'bag') {
      const entries = info.childEntries.map((child) => child.entry.id);
      if (info.childEntries.some((child) => child.node.kind !== 'simple')) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [
                error(
                  'XMP_VALUE_INVALID',
                  'XMP text-list item is not simple text.'
                ),
              ],
              entryIds: entries,
            },
          ],
        };
      }
      return {
        occurrences: [
          {
            value: {
              kind: 'text-list',
              items: info.childEntries.map((child) => ({
                kind: 'text' as const,
                text: child.node.text ?? '',
                ...(child.node.lang === undefined
                  ? null
                  : {lang: child.node.lang}),
              })),
            },
            state: 'known',
            diagnostics: [],
            entryIds: entries,
          },
        ],
      };
    }
    return invalid(
      error(
        'XMP_VALUE_INVALID',
        `${definition.id} XMP property must be a text list.`
      )
    );
  }
  if (definition.valueKind === 'integer-list') {
    let texts: Array<{text: string; id?: string}>;
    if (node.kind === 'simple') {
      texts = [{text: node.text ?? '', id: info.ownEntry?.id}];
    } else if (
      node.kind === 'seq' ||
      node.kind === 'bag' ||
      node.kind === 'alt'
    ) {
      texts = info.childEntries.map((child) => ({
        text: child.node.text ?? '',
        id: child.entry.id,
      }));
    } else {
      return invalid(
        error(
          'XMP_VALUE_INVALID',
          `${definition.id} XMP property is not an integer list.`
        )
      );
    }
    const values: Array<number> = [];
    const entryIds: Array<string> = [];
    for (const item of texts) {
      if (item.id !== undefined) {
        entryIds.push(item.id);
      }
      if (!/^\s*[+-]?\d+\s*$/.test(item.text)) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [
                error(
                  'VALUE_INVALID',
                  `${definition.id} contains a non-integer item.`
                ),
              ],
              entryIds,
            },
          ],
        };
      }
      const parsed = parseIntegerText(item.text);
      if (!parsed.ok) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [parsed.error],
              entryIds,
            },
          ],
        };
      }
      values.push(parsed.value);
    }
    return {
      occurrences: [
        {
          value: {kind: 'integer-list', values},
          state: 'known',
          diagnostics: [],
          entryIds,
        },
      ],
    };
  }
  if (definition.valueKind === 'code') {
    const scalar = singleString(info);
    if ('error' in scalar) {
      return {
        occurrences: [
          {
            value: null,
            state: 'invalid',
            diagnostics: [scalar.error],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    if (!definition.codeScheme) {
      return {
        occurrences: [
          {
            value: null,
            state: 'invalid',
            diagnostics: [
              error(
                'FIELD_CODEC_MISSING',
                `${definition.id} has no code scheme.`
              ),
            ],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    const numeric = /^\s*(0|[1-9]\d*)\s*$/.exec(scalar.text);
    const decoded = numeric
      ? (() => {
          const number = Number(numeric[1]);
          return Number.isSafeInteger(number)
            ? codeFromExifNumber(definition.codeScheme, number)
            : errorResultLocal(
                'VALUE_INVALID',
                `${definition.id} code is outside safe integers.`
              );
        })()
      : codeFromXmpValue(definition.codeScheme, scalar.text.trim());
    if (!decoded.ok) {
      return {
        occurrences: [
          {
            value: null,
            state: 'invalid',
            diagnostics: [decoded.error],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    return {
      occurrences: [
        {
          value: decoded.value,
          state: 'known',
          diagnostics: [],
          entryIds: scalar.entryIds,
        },
      ],
    };
  }
  if (definition.valueKind === 'coordinate') {
    const scalar = singleString(info);
    if ('error' in scalar) {
      return {
        occurrences: [
          {
            value: null,
            state: 'invalid',
            diagnostics: [scalar.error],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    const parsed = decodeXmpCoordinate(
      scalar.text,
      definition.id === 'gps.latitude' ? 'latitude' : 'longitude'
    );
    return {
      occurrences: [
        {
          value: parsed.value,
          state: parsed.value ? 'known' : 'invalid',
          diagnostics: parsed.diagnostics,
          entryIds: scalar.entryIds,
        },
      ],
    };
  }
  if (definition.valueKind === 'temporal') {
    const scalar = singleString(info);
    if ('error' in scalar) {
      return {
        occurrences: [
          {
            value: null,
            state: 'invalid',
            diagnostics: [scalar.error],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    const parsed = parseIsoTemporal(
      scalar.text,
      definition.id === 'gps.dateTime'
        ? {defaultZone: 'defined-utc'}
        : undefined
    );
    return {
      occurrences: [
        {
          value: parsed.value,
          state: parsed.state,
          diagnostics: parsed.diagnostics,
          entryIds: scalar.entryIds,
        },
      ],
    };
  }
  if (definition.valueKind === 'flash') {
    if (node.kind !== 'struct') {
      return invalid(
        error('FLASH_INVALID', 'XMP exif:Flash must be a struct.')
      );
    }
    const parsed = decodeXmpFlashNode(node);
    return {
      occurrences: [
        {
          value: parsed.value,
          state: parsed.value ? 'known' : 'invalid',
          diagnostics: parsed.diagnostics,
          entryIds: baseEntryIds,
        },
      ],
    };
  }
  if (definition.valueKind === 'measure') {
    if (definition.id === 'gps.altitude') {
      const scalar = singleString(info);
      if ('error' in scalar) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [scalar.error],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const magnitude = parseRationalText(scalar.text);
      if (!magnitude.ok) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [magnitude.error],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const refInfo = findInfo(context, XMP_NAMESPACES.exif, 'GPSAltitudeRef');
      if (!refInfo) {
        return {
          occurrences: [
            {
              value: null,
              state: 'incomplete',
              diagnostics: [
                warning(
                  'GPS_ALTITUDE_REFERENCE_MISSING',
                  'XMP GPS altitude has no reference companion.'
                ),
              ],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const refScalar = singleString(refInfo);
      if ('error' in refScalar) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [refScalar.error],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const refValue = parseIntegerText(refScalar.text);
      if (!refValue.ok || (refValue.value !== 0 && refValue.value !== 1)) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [
                error(
                  'GPS_ALTITUDE_REFERENCE_INVALID',
                  'XMP GPS altitude reference is not 0 or 1.'
                ),
              ],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const number = rationalToNumber(magnitude.value);
      if (!Number.isFinite(number) || number < 0) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [
                error(
                  'GPS_ALTITUDE_INVALID',
                  'XMP GPS altitude is not a non-negative finite rational.'
                ),
              ],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const signed = refValue.value === 1 ? -number : number;
      const exact = {
        numerator:
          refValue.value === 1
            ? -magnitude.value.numerator
            : magnitude.value.numerator,
        denominator: magnitude.value.denominator,
      };
      return {
        occurrences: [
          {
            value: {kind: 'measure', value: signed, unit: 'm', exact},
            state: 'known',
            diagnostics: [],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    if (
      definition.id === 'technical.xResolution' ||
      definition.id === 'technical.yResolution'
    ) {
      const scalar = singleString(info);
      if ('error' in scalar) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [scalar.error],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const parsed = parseRationalText(scalar.text);
      if (!parsed.ok) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [parsed.error],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const unitInfo = findInfo(context, XMP_NAMESPACES.tiff, 'ResolutionUnit');
      if (!unitInfo) {
        return {
          occurrences: [
            {
              value: null,
              state: 'incomplete',
              diagnostics: [
                warning(
                  'RESOLUTION_UNIT_MISSING',
                  'XMP resolution has no ResolutionUnit companion.'
                ),
              ],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const unitScalar = singleString(unitInfo);
      if ('error' in unitScalar) {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [unitScalar.error],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const normalized = unitScalar.text.trim().toLowerCase();
      let unit: 2 | 3;
      if (
        normalized === '2' ||
        normalized === 'inches' ||
        normalized === 'inch'
      ) {
        unit = 2;
      } else if (
        normalized === '3' ||
        normalized === 'cm' ||
        normalized === 'centimeters'
      ) {
        unit = 3;
      } else {
        return {
          occurrences: [
            {
              value: null,
              state: 'invalid',
              diagnostics: [
                error(
                  'RESOLUTION_UNIT_INVALID',
                  'XMP tiff:ResolutionUnit has no px/in meaning.'
                ),
              ],
              entryIds: scalar.entryIds,
            },
          ],
        };
      }
      const measure =
        unit === 3
          ? resolutionFromPixelsPerCentimeter(parsed.value)
          : measureFromRational(parsed.value, 'px/in');
      return {
        occurrences: [
          {
            value: measure,
            state: measure ? 'known' : 'invalid',
            diagnostics: measure
              ? []
              : [
                  error(
                    'RESOLUTION_INVALID',
                    'XMP resolution conversion is not exact.'
                  ),
                ],
            entryIds: scalar.entryIds,
          },
        ],
      };
    }
    const parsed = parseMeasureText(definition, info);
    return {
      occurrences: [
        {
          value: parsed.value,
          state: parsed.state,
          diagnostics: parsed.diagnostics,
          entryIds: parsed.entryIds,
        },
      ],
    };
  }
  return invalid(
    error(
      'FIELD_CODEC_MISSING',
      `No XMP decoder exists for field ${definition.id}.`
    )
  );
}

function errorResultLocal(
  code: string,
  message: string
): {ok: false; error: Diagnostic} {
  return {ok: false, error: error(code, message)};
}
