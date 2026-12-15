import { describe, it, expect } from 'vitest'
import {
  parseSheetRows, getArea, getBaseAbbr, getDetailAbbr, classifyColor, rgbToHex,
  parseCourseDetails, parseFullDate, detailKey, AREA_MAP, cleanCode, isYmhcVenue, ymhcVenue, YMHC_CODE,
} from '@/lib/sheets'
import { buildSheet, fmtAt, plainRow } from './helpers'
import type { CellFormat, SheetMerge } from '@/lib/types'

// Build a 1st-year "section" layout schedule: a room row directly above a "Sec A…" header row,
// then body rows of [date, time, ...section cells]. Mirrors the real A–H sheet.
function buildSection(opts: {
  rooms: string[]; sections: string[]; body: string[][]
  fmt?: Record<string, string>   // "row,col" → bg hex, where row indexes the BODY (0-based)
  merges?: SheetMerge[]
}) {
  const width = 2 + opts.sections.length
  const roomRow = ['', '', ...opts.rooms]
  const headerRow = ['', '', ...opts.sections.map((s) => `Sec ${s}`)]
  const rows = [roomRow, headerRow, ...opts.body]
  const blank = (): CellFormat[] => Array.from({ length: width }, () => ({ bgColor: null, strikethrough: false }))
  const format: CellFormat[][] = rows.map(() => blank())
  for (const [k, hex] of Object.entries(opts.fmt ?? {})) {
    const [r, c] = k.split(',').map(Number)
    format[2 + r][c] = { bgColor: hex, strikethrough: false }
  }
  return { rows, format, merges: opts.merges }
}

describe('parseSheetRows — schedule matrix', () => {
  it('parses a normal class row: date, time, room=section, sheet_tab', () => {
    const data = buildSheet([
      ['Tuesday, 9 June, 2026', '09.15-10.30', 'GT-A', 'IAPM-A', 'ST (FIN-Core)', 'PSM (LSM-Core)'],
    ])
    const rows = parseSheetRows(data.sheet1)
    expect(rows).toHaveLength(4)
    const gt = rows.find((r) => r.course_code === 'GT-A')!
    expect(gt.session_date).toBe('2026-06-09')
    expect(gt.start_time).toBe('09:15')
    expect(gt.end_time).toBe('10:30')
    expect(gt.room).toBe('D1')          // the division code IS the room
    expect(gt.sheet_tab).toBe('PGP-29 D1')
    expect(gt.day_of_week).toBe('TUE')
    expect(gt.is_common).toBe(false)
    expect(gt.event_kind).toBe('class')
  })

  it('maps each section column to its own programme label', () => {
    const data = buildSheet([
      ['Tuesday, 9 June, 2026', '09.15-10.30', 'GT-A', 'IAPM-A', 'ST (FIN-Core)', 'PSM (LSM-Core)'],
    ])
    const rows = parseSheetRows(data.sheet1)
    expect(rows.find((r) => r.course_code === 'ST (FIN-Core)')!.sheet_tab).toBe('PGPFIN06 E1')
    expect(rows.find((r) => r.course_code === 'PSM (LSM-Core)')!.sheet_tab).toBe('PGPLSM06 E2')
  })

  it('parses dotted, colon and spaced time ranges identically', () => {
    for (const t of ['09.15-10.30', '09:15-10:30', '9.15 - 10.30']) {
      const data = buildSheet([['Tuesday, 9 June, 2026', t, 'GT-A', '', '', '']])
      const gt = parseSheetRows(data.sheet1)[0]
      expect([gt.start_time, gt.end_time]).toEqual(['09:15', '10:30'])
    }
  })

  it('skips filler cells (LUNCH BREAK, MEETING, REGISTRATION) and empty cells', () => {
    const data = buildSheet([
      ['Wednesday, 10 June, 2026', '13.30-14.30', 'LUNCH BREAK', '', '', ''],
      ['Wednesday, 10 June, 2026', '09.15-10.30', 'MEETING', 'CB', '', ''],
    ])
    const rows = parseSheetRows(data.sheet1)
    const codes = rows.map((r) => r.course_code)
    expect(codes).toContain('CB')
    expect(codes).not.toContain('LUNCH BREAK')
    expect(codes).not.toContain('MEETING')
    expect(codes).not.toContain('')
  })

  it('captures an exam row as a common event for everyone', () => {
    const data = buildSheet([
      ['Saturday, 11 July, 2026', '09.00-12.00', 'MID TERM EXAMINATION', '', '', ''],
    ])
    const rows = parseSheetRows(data.sheet1)
    const exam = rows.find((r) => r.is_common)
    expect(exam).toBeDefined()
    expect(exam!.event_kind).toBe('exam')
    expect(exam!.session_date).toBe('2026-07-11')
    expect(exam!.sheet_tab).toBe('COMMON')
  })

  it('spans a merged multi-day exam banner across its blank dated rows', () => {
    const data = buildSheet([
      ['Saturday, 22 August, 2026', '', 'END TERM EXAMINATION', '', '', ''],
      ['Sunday, 23 August, 2026', '', '', '', '', ''],
      ['Monday, 24 August, 2026', '', '', '', '', ''],
    ])
    const exams = parseSheetRows(data.sheet1).filter((r) => r.is_common)
    const dates = exams.map((e) => e.session_date).sort()
    expect(dates).toEqual(['2026-08-22', '2026-08-23', '2026-08-24'])
  })

  // Regression: an amber "MDP Programme" cell merged vertically over ONE section column
  // (blocking that classroom for several days) must not swallow the anchor row's classes.
  it('parses classes alongside an amber block confined to one section column', () => {
    const body = [
      ['Friday, 17 July, 2026', '09.15-10.30', 'CONSULTING', 'SDM', 'ST (FIN-Core)', 'MDP Programme'],
      ['Friday, 17 July, 2026', '10.45-12.00', 'GT-A', 'IAPM-A', 'PSM (LSM-Core)', ''],
      ['Saturday, 18 July, 2026', '09.15-10.30', '', '', '', ''],
    ]
    const data = buildSheet(body, [fmtAt(5, { bgColor: '#ffc000', strikethrough: false }), plainRow(), plainRow()])
    const merges: SheetMerge[] = [{ startRow: 2, endRow: 5, startCol: 5, endCol: 6 }] // E2 column, both days
    const parsed = parseSheetRows(data.sheet1, { format: data.sheet1_format, merges })

    const classes = parsed.filter((r) => !r.is_common).map((r) => r.course_code)
    expect(classes.sort()).toEqual(['CONSULTING', 'GT-A', 'IAPM-A', 'PSM (LSM-Core)', 'SDM', 'ST (FIN-Core)'])

    const events = parsed.filter((r) => r.is_common)
    expect(events.map((e) => e.session_date).sort()).toEqual(['2026-07-17', '2026-07-18'])
    expect(events[0].course_name).toBe('MDP Programme (E2)')   // common event, tagged with the room
    expect(events[0].event_kind).toBe('event')
    expect(events[0].sheet_tab).toBe('COMMON')
    expect(events[0].room).toBe('E2')
  })

  // Regression (Term VI): the sheet stopped colouring its MDP/PMWL and simulation blocks amber.
  // With only the colour check they parsed as ordinary CLASSES, so "PMWL Batch 1 (MDP Auditorium)"
  // and "PGP-29 INTEGRATIVE BUSINESS SIMULATION" reached the elective picker with no faculty,
  // credits or area. They are batch-wide activities, never something a student picks.
  it('treats UNCOLOURED MDP / PMWL / simulation blocks as common events, not classes', () => {
    const body = [
      ['Monday, 4 January, 2027', '09.15-10.30', 'BG', 'SS', 'PEEF (FIN)', 'LSM-06 INTEGRATIVE SIMULATION'],
      ['Tuesday, 5 January, 2027', '10.45-12.00', 'PMWL Batch 1 (MDP Auditorium)', 'DAR', 'ECA (FIN)', ''],
      ['Wednesday, 6 January, 2027', '09.15-10.30', 'PGP-29 INTEGRATIVE BUSINESS SIMULATION', '', '', ''],
    ]
    // No format rows at all — exactly the Term VI case. Each block carries its own merge
    // confined to ONE section column, as the live sheet does; that is what keeps the rest of
    // the row's classes parsing instead of the row reading as a whole-batch banner.
    // (Header is 2 rows, so body row N is sheet row N+2. Section cols: D1=2 D2=3 E1=4 E2=5.)
    const merges: SheetMerge[] = [
      { startRow: 2, endRow: 3, startCol: 5, endCol: 6 }, // LSM simulation → E2
      { startRow: 3, endRow: 4, startCol: 2, endCol: 3 }, // PMWL Batch 1   → D1
      { startRow: 4, endRow: 5, startCol: 2, endCol: 3 }, // PGP-29 sim     → D1
    ]
    const parsed = parseSheetRows(buildSheet(body).sheet1, { merges })

    const classes = parsed.filter((r) => !r.is_common).map((r) => r.course_code).sort()
    expect(classes).toEqual(['BG', 'DAR', 'ECA (FIN)', 'PEEF (FIN)', 'SS'])

    const events = parsed.filter((r) => r.is_common)
    const names = events.map((e) => e.course_name)
    expect(names.some((n) => /LSM-06 INTEGRATIVE SIMULATION/.test(n))).toBe(true)
    expect(names.some((n) => /PMWL Batch 1/.test(n))).toBe(true)
    expect(names.some((n) => /PGP-29 INTEGRATIVE BUSINESS SIMULATION/.test(n))).toBe(true)
    // They are events, NOT exams — only exam wording may claim that kind.
    expect(events.every((e) => e.event_kind === 'event')).toBe(true)
    expect(events.every((e) => e.sheet_tab === 'COMMON')).toBe(true)
  })

  it('still marks genuine exam wording as an exam, not a plain event', () => {
    const body = [['Sunday, 14 March, 2027', '', 'END TERM EXAMINATION', '', '', '']]
    const parsed = parseSheetRows(buildSheet(body).sheet1).filter((r) => r.is_common)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].event_kind).toBe('exam')
  })

  // The activity wording must not swallow real courses. The grid holds short abbreviations, so
  // these words cannot appear in a course cell — this pins that assumption.
  it('does not mistake a real Term VI course code for an activity block', () => {
    const body = [
      ['Monday, 4 January, 2027', '09.15-10.30', 'AIS', 'MME', 'EIL (FIN-Core)', 'STA-A'],
      ['Monday, 4 January, 2027', '10.45-12.00', 'CSGP-B', 'PPBM', 'SBRA (FIN)', 'CCC-A'],
    ]
    const parsed = parseSheetRows(buildSheet(body).sheet1)
    expect(parsed.filter((r) => r.is_common)).toHaveLength(0)
    expect(parsed.filter((r) => !r.is_common)).toHaveLength(8)
  })

  // Regression: a Quizzes banner row that sits INSIDE another block's row range must take its
  // dates from its OWN merge, not the enclosing block's (which spans more days).
  it('an event banner inside a column block’s row range keeps its own dates', () => {
    const body = [
      ['Thursday, 23 July, 2026', '09.15-10.30', 'FC', 'MITPS', 'FIS (FIN-Core)', 'MDP Programme'],
      ['Thursday, 23 July, 2026', '14.30-15.45', 'Quizzes', '', '', ''],
      ['Friday, 24 July, 2026', '09.15-10.30', 'CONSULTING', 'SDM', 'ST (FIN-Core)', ''],
      ['Friday, 24 July, 2026', '14.30-15.45', 'GT-C', 'GC-A', 'EITRM', ''],
    ]
    const data = buildSheet(body, [
      fmtAt(5, { bgColor: '#ffc000', strikethrough: false }),
      fmtAt(2, { bgColor: '#ffc000', strikethrough: false }),
      plainRow(), plainRow(),
    ])
    const merges: SheetMerge[] = [
      { startRow: 2, endRow: 6, startCol: 5, endCol: 6 }, // MDP block: E2 column, both days
      { startRow: 3, endRow: 4, startCol: 2, endCol: 5 }, // Quizzes banner: one row, cols D1-E1
    ]
    const parsed = parseSheetRows(data.sheet1, { format: data.sheet1_format, merges })
    const quizzes = parsed.filter((r) => r.is_common && /quiz/i.test(r.course_name))
    expect(quizzes.map((q) => q.session_date)).toEqual(['2026-07-23']) // NOT also the 24th
    expect(quizzes[0].course_name).toBe('Quizzes')                    // majority width → no room suffix
    // Friday's classes at both slots are intact.
    const friday = parsed.filter((r) => !r.is_common && r.session_date === '2026-07-24').map((r) => r.course_code)
    expect(friday.sort()).toEqual(['CONSULTING', 'EITRM', 'GC-A', 'GT-C', 'SDM', 'ST (FIN-Core)'])
  })

  it('still treats a full-width amber merge as a whole-row banner', () => {
    const body = [
      ['Monday, 20 July, 2026', '09.15-10.30', 'FOUNDATION DAY', '', '', ''],
      ['Tuesday, 21 July, 2026', '09.15-10.30', '', '', '', ''],
    ]
    const data = buildSheet(body, [fmtAt(2, { bgColor: '#ffc000', strikethrough: false }), plainRow()])
    const merges: SheetMerge[] = [{ startRow: 2, endRow: 4, startCol: 2, endCol: 6 }] // all section columns
    const parsed = parseSheetRows(data.sheet1, { format: data.sheet1_format, merges })
    expect(parsed.filter((r) => !r.is_common)).toHaveLength(0)
    const events = parsed.filter((r) => r.is_common)
    expect(events[0].course_name).toBe('FOUNDATION DAY')       // no room suffix on banners
    expect(events.map((e) => e.session_date).sort()).toEqual(['2026-07-20', '2026-07-21'])
  })

  it('drops rows with an unparseable date', () => {
    const data = buildSheet([['No date here', '09.15-10.30', 'GT-A', '', '', '']])
    expect(parseSheetRows(data.sheet1)).toHaveLength(0)
  })

  it('drops a normal class row with no time (only exams may be timeless)', () => {
    const data = buildSheet([['Tuesday, 9 June, 2026', '', 'GT-A', '', '', '']])
    expect(parseSheetRows(data.sheet1)).toHaveLength(0)
  })
})

describe('parseSheetRows — section layout (1st year)', () => {
  it('parses Sec A–B classes: code, room from the row above, sheet_tab = section letter', () => {
    const { rows, format } = buildSection({
      rooms: ['CR A1', 'CR B2'],
      sections: ['A', 'B'],
      body: [['Tuesday, January 6, 2026', '09.15-10.30', 'SM', 'GT']],
    })
    const parsed = parseSheetRows(rows, { layout: 'section', format })
    const sm = parsed.find((r) => r.course_code === 'SM')!
    expect(sm.sheet_tab).toBe('A')
    expect(sm.room).toBe('CR A1')
    expect(sm.session_date).toBe('2026-01-06')   // month-first date
    expect(sm.start_time).toBe('09:15')
    expect(sm.day_of_week).toBe('TUE')
    expect(sm.is_common).toBe(false)
    const gt = parsed.find((r) => r.course_code === 'GT')!
    expect(gt.sheet_tab).toBe('B')
    expect(gt.room).toBe('CR B2')
  })

  it('keeps SESS as a real class (not filtered)', () => {
    const { rows, format } = buildSection({
      rooms: ['CR A1', 'CR B2'], sections: ['A', 'B'],
      body: [['Tuesday, January 6, 2026', '11.00-12.15', 'SESS', 'GT']],
    })
    const parsed = parseSheetRows(rows, { layout: 'section', format })
    expect(parsed.find((r) => r.course_code === 'SESS')?.sheet_tab).toBe('A')
  })

  it('emits an amber holiday as a common event spanning its merged dates', () => {
    const { rows, format, merges } = buildSection({
      rooms: ['CR A1', 'CR B2'], sections: ['A', 'B'],
      body: [
        ['Monday, January 26, 2026', '', 'REPUBLIC DAY', ''],
        ['Tuesday, January 27, 2026', '', '', ''],
      ],
      fmt: { '0,2': '#ffc000' },                       // amber at body row 0, col 2
      merges: [{ startRow: 2, endRow: 4, startCol: 2, endCol: 4 }],
    })
    const events = parseSheetRows(rows, { layout: 'section', format, merges }).filter((r) => r.is_common)
    expect(events.every((e) => e.event_kind === 'event')).toBe(true)
    expect(events.map((e) => e.session_date).sort()).toEqual(['2026-01-26', '2026-01-27'])
    expect(events[0].course_name).toBe('REPUBLIC DAY')
    expect(events[0].sheet_tab).toBe('COMMON')
  })

  it('spans a merged END TERM EXAMINATION banner across its dates (by text, no colour needed)', () => {
    const { rows, format, merges } = buildSection({
      rooms: ['CR A1', 'CR B2'], sections: ['A', 'B'],
      body: [
        ['Saturday, May 9, 2026', '', 'END TERM EXAMINATION', ''],
        ['Sunday, May 10, 2026', '', '', ''],
        ['Monday, May 11, 2026', '', '', ''],
      ],
      merges: [{ startRow: 2, endRow: 5, startCol: 2, endCol: 4 }],
    })
    const exams = parseSheetRows(rows, { layout: 'section', format, merges }).filter((r) => r.is_common)
    expect(exams.every((e) => e.event_kind === 'exam')).toBe(true)
    expect(exams.map((e) => e.session_date).sort()).toEqual(['2026-05-09', '2026-05-10', '2026-05-11'])
  })
})

describe('parseFullDate — day-first and month-first', () => {
  it('parses day-first (2nd-year sheet)', () => {
    expect(parseFullDate('Tuesday, 9 June, 2026')).toBe('2026-06-09')
  })
  it('parses month-first (1st-year sheet)', () => {
    expect(parseFullDate('Tuesday, January 6, 2026')).toBe('2026-01-06')
    expect(parseFullDate('Monday, January 26, 2026')).toBe('2026-01-26')
  })
  it('returns empty for an unparseable date', () => {
    expect(parseFullDate('No date here')).toBe('')
  })
})

describe('classifyColor — amber events distinct from cancellations', () => {
  it('classifies amber/orange as event (not red)', () => {
    expect(classifyColor('#ffc000')).toBe('event')
    expect(classifyColor('#ff9900')).toBe('event')
  })
  it('keeps saturated and light reds as red', () => {
    expect(classifyColor('#ff0000')).toBe('red')
    expect(classifyColor('#f4cccc')).toBe('red')   // light red 3 — high blue, not amber
  })
})

describe('parseCourseDetails — section layout (faculty per section group)', () => {
  const sheet2 = [
    ['Course', 'Abbr', 'Credit', 'Section Allocation', 'Faculty'],
    ['Strategic Management', 'SM', '3', 'AB', 'Prof. Rameshan'],
    ['', '', '', 'CD', 'Prof. Nandakumar'],
  ]
  it('keys faculty by (abbr, section) while name/credit come from the abbr row', () => {
    const map = parseCourseDetails(sheet2, 'section')
    expect(map.get('SM|A')?.faculty).toBe('Prof. Rameshan')
    expect(map.get('SM|B')?.faculty).toBe('Prof. Rameshan')
    expect(map.get('SM|C')?.faculty).toBe('Prof. Nandakumar')
    expect(map.get('SM|D')?.faculty).toBe('Prof. Nandakumar')
    expect(map.get('SM')?.name).toBe('Strategic Management')
    expect(map.get('SM')?.credits).toBe('3')
  })
  it('detailKey targets ABBR|SECTION with an ABBR fallback', () => {
    expect(detailKey('SM', 'A', 'section')).toEqual({ primary: 'SM|A', fallback: 'SM' })
    expect(detailKey('GT-A', 'B', 'division')).toEqual({ primary: 'GT-A', fallback: 'GT' })
  })
})

describe('getArea — programme qualifiers take priority over base-abbr map', () => {
  it('routes FIN/LSM core & elective by qualifier, not base abbreviation', () => {
    expect(getArea('EIL (FIN-Core)')).toBe('FIN Core')
    expect(getArea('ECA (FIN)')).toBe('FIN Elective')   // not FAC (ECA→FAC in AREA_MAP)
    expect(getArea('SBRA (FIN)')).toBe('FIN Elective')
    // Term VI offers no LSM courses, but the qualifier routing must keep working for the term
    // that next does — these are shape assertions, not catalog ones.
    expect(getArea('XX (LSM-Core)')).toBe('LSM Core')
    expect(getArea('XX (LSM)')).toBe('LSM Elective')
  })
  it('falls back to the area map for plain electives', () => {
    expect(getArea('BG')).toBe('ECO')
    expect(getArea('CCC-A')).toBe('OBHR')               // section suffix stripped first
    expect(getArea('CSGP-B')).toBe('SM')
    expect(getArea('ECA')).toBe('FAC')
    expect(getArea('SM')).toBe('MM')                    // Strategic Marketing, not the SM area
  })
  it('returns Other for unknown codes', () => {
    expect(getArea('ZZZ-Q')).toBe('Other')
  })

  // Every code the Term VI schedule tab actually carries must resolve to a real area. A course
  // missing from AREA_MAP silently lands in "Other" at the bottom of the picker, which is how a
  // rollover goes half-done without anything failing.
  it('covers every course code in the Term VI schedule', () => {
    const TERM_VI_CODES = [
      'AIS', 'BG', 'CCC-A', 'CCC-B', 'CSGP-A', 'CSGP-B', 'DAR', 'DPI', 'ECA', 'ECA (FIN)',
      'EIL (FIN-Core)', 'ENV', 'MME', 'PEEF (FIN)', 'PPA', 'PPBM', 'RAI', 'SBRA (FIN)',
      'SM', 'SS', 'STA-A', 'STA-B',
    ]
    for (const code of TERM_VI_CODES) {
      expect(getArea(code), `${code} fell through to Other`).not.toBe('Other')
    }
  })
})

describe('getBaseAbbr / getDetailAbbr — cross-sheet matching', () => {
  it('strips section suffixes and qualifiers for the base', () => {
    expect(getBaseAbbr('GT-A')).toBe('GT')
    expect(getBaseAbbr('SOMA-B')).toBe('SOMA')
    expect(getBaseAbbr('FC (FIN)')).toBe('FC')
    expect(getBaseAbbr('CV (FIN-Core)')).toBe('CV')
  })
  it('normalises Sheet-2 lookup keys (spacing, section, alias)', () => {
    expect(getDetailAbbr('EIL (FIN-Core)')).toBe('EIL(FIN-CORE)')
    expect(getDetailAbbr('EIL(FIN-Core)')).toBe('EIL(FIN-CORE)')  // missing space
    expect(getDetailAbbr('DS-A (LSM-Core)')).toBe('DS(LSM-CORE)') // section stripped
    expect(getDetailAbbr('STA-B')).toBe('STA')
    // ABBR_ALIAS is empty for Term VI — an un-aliased code passes through untouched.
    expect(getDetailAbbr('CSGP-A')).toBe('CSGP')
  })
})

describe('classifyColor / rgbToHex — cancellation/addition detection', () => {
  it('detects saturated and pastel reds', () => {
    expect(classifyColor('#ff0000')).toBe('red')
    expect(classifyColor('#f4cccc')).toBe('red')   // Google "light red 3"
  })
  it('detects saturated and pastel greens', () => {
    expect(classifyColor('#00ff00')).toBe('green')
    expect(classifyColor('#d9ead3')).toBe('green')  // Google "light green 3"
  })
  it('treats white, grey and null as normal', () => {
    expect(classifyColor(null)).toBe('normal')
    expect(classifyColor('#ffffff')).toBe('normal')
    expect(classifyColor('#cccccc')).toBe('normal')
  })
  it('rgbToHex converts floats and maps near-white to null', () => {
    expect(rgbToHex({ red: 1, green: 0, blue: 0 })).toBe('#ff0000')
    expect(rgbToHex({ red: 1, green: 1, blue: 1 })).toBeNull()
    expect(rgbToHex(null)).toBeNull()
    expect(rgbToHex(undefined)).toBeNull()
  })
  it('round-trips a pastel red through rgbToHex → classifyColor', () => {
    const hex = rgbToHex({ red: 0.957, green: 0.8, blue: 0.8 })
    expect(classifyColor(hex)).toBe('red')
  })
})

describe('parseCourseDetails — Sheet-2 enrichment lookup', () => {
  const sheet2 = [
    ['Abbreviation', 'Course Name', 'Credits', 'Faculty'],
    ['IF (FIN-Core)', 'International Finance (FIN-Core)', '3', 'Prof. Ekta Sikarwar'],
    ['OSD(FIN-Core)', 'Organizational Structure & Design (FIN-Core)', '3', 'Prof. Shameem S'],
    ['MOS', 'Marketing Of Services', '3', 'Prof. Joshy Joseph'],
    ['', '', '', ''],
  ]
  it('keys rows so schedule codes resolve via getDetailAbbr', () => {
    const map = parseCourseDetails(sheet2)
    expect(map.get(getDetailAbbr('IF (FIN-Core)'))?.faculty).toBe('Prof. Ekta Sikarwar')
    expect(map.get(getDetailAbbr('OSD (FIN-Core)'))?.faculty).toBe('Prof. Shameem S')
    expect(map.get(getDetailAbbr('MOS'))?.name).toBe('Marketing Of Services')
  })
  it('ignores blank rows', () => {
    expect(parseCourseDetails(sheet2).size).toBe(3)
  })
})

// The Course Details tab changes shape between terms. Term V listed a split course once PER
// SECTION ("GT-A", "GT-B"); Term IV and Term VI list it once ("CCC") with the sections in their
// own column. detailKey has to resolve both or every split course loses its name, faculty and
// credits — which is why it tries the exact code first and the section-stripped key second.
describe('parseCourseDetails — division layout, per-section abbr rows (Term V shape)', () => {
  const sheet2 = [
    ['PGP 29/FIN 06/LSM 06 Term V'],
    ['Academic Year-2026-27'],
    ['Sl.No', 'Programme', 'Course', 'Section', 'Abbr.', 'Credit', 'Faculty'],
    ['1.0', 'PGP 29', 'Game Theory', 'A', 'GT-A', '3.0', 'Prof. Anirban Ghatak'],
    ['2.0', '', 'Game Theory', 'B', 'GT-B', '3.0', 'Prof. Anirban Ghatak'],
    ['3.0', '', 'Consumer Behaviour', 'A', 'CB', '3.0', 'Prof. Aishwarya Ramasundaram'],
    ['1.0', 'PGPLSM06', 'Experiential Marketing', 'A', 'EM (LSM)', '2.0', 'Prof. Deepak S Kumar'],
  ]
  const map = parseCourseDetails(sheet2, 'division')
  const lookup = (code: string) => {
    const { primary, fallback } = detailKey(code, 'PGP-29 D1', 'division')
    return map.get(primary) ?? map.get(fallback)
  }

  it('finds the header row below the two title rows', () => {
    expect(map.size).toBe(4)
  })
  it('resolves a per-section code to its own row', () => {
    expect(lookup('GT-A')?.name).toBe('Game Theory')
    expect(lookup('GT-B')?.faculty).toBe('Prof. Anirban Ghatak')
    expect(lookup('GT-A')?.credits).toBe('3.0')
  })
  it('resolves an unsplit code and a programme-qualified code', () => {
    expect(lookup('CB')?.name).toBe('Consumer Behaviour')
    expect(lookup('EM (LSM)')?.faculty).toBe('Prof. Deepak S Kumar')
  })
  it('falls back to the section-stripped key when a tab lists a course once (Term IV shape)', () => {
    const t4 = parseCourseDetails([
      ['Abbr', 'Course', 'Credit', 'Faculty'],
      ['GT', 'Game Theory', '3', 'Prof. Anirban Ghatak'],
    ], 'division')
    const { primary, fallback } = detailKey('GT-A', 'PGP-29 D1', 'division')
    expect(t4.get(primary)).toBeUndefined()
    expect(t4.get(fallback)?.name).toBe('Game Theory')
  })
})

// Term VI's real tab: a "Section" column carrying "A"/"AB"/"B", an Abbr WITHOUT the suffix, and
// the faculty column headed "Professor" rather than "Faculty".
describe('parseCourseDetails — division layout, Term VI tab shape', () => {
  const sheet2 = [
    ['Programme', 'Abbr', 'Course Name', 'Section', 'Credits', 'Professor'],
    ['PGP', 'BG', 'Business and Government', 'A', '3.0', 'Prof. Shubhasis Dey'],
    ['PGP', 'CCC', 'Cross Cultural Communication', 'AB', '3.0', 'Prof. Deepa Sethi'],
    ['PGP', 'STA', 'Story Telling Artistry', 'AB', '3.0', 'Prof. Nivedhitha K.S'],
    ['PGPFIN', 'EIL (FIN-Core)', 'Emotional Intelligence and Leadership (FIN-Core)', 'A', '3.0', 'Prof. Priya Nair Rajeev'],
    ['PGPFIN', 'ECA (FIN)', 'Economics of Cryptoassets', 'A', '3.0', 'Prof. Qambar Abidi'],
  ]
  const map = parseCourseDetails(sheet2, 'division')
  const lookup = (code: string) => {
    const { primary, fallback } = detailKey(code, 'PGP-29 D1', 'division')
    return map.get(primary) ?? map.get(fallback)
  }

  it('reads the "Professor" column as the faculty', () => {
    expect(lookup('BG')?.faculty).toBe('Prof. Shubhasis Dey')
    expect(lookup('BG')?.credits).toBe('3.0')
  })
  it('resolves a split course whose Abbr carries no section suffix', () => {
    expect(lookup('CCC-A')?.name).toBe('Cross Cultural Communication')
    expect(lookup('CCC-B')?.name).toBe('Cross Cultural Communication')
    expect(lookup('STA-A')?.faculty).toBe('Prof. Nivedhitha K.S')
    expect(lookup('STA-B')?.faculty).toBe('Prof. Nivedhitha K.S')
  })
  it('resolves the programme-qualified FIN codes', () => {
    expect(lookup('EIL (FIN-Core)')?.faculty).toBe('Prof. Priya Nair Rajeev')
    expect(lookup('ECA (FIN)')?.name).toBe('Economics of Cryptoassets')
  })
})

describe('YMHC venue special-case (one-off admin data fix)', () => {
  it('cleanCode collapses an embedded newline into one line', () => {
    expect(cleanCode('YMHC\nMN Common Room')).toBe('YMHC MN Common Room')
    expect(cleanCode('GT-A')).toBe('GT-A')
    expect(cleanCode('  ST   (FIN-Core) ')).toBe('ST (FIN-Core)')
  })
  // The venue wording has changed several times through the term; all four of these appeared
  // in the live sheet at once, and each used to become its own course in the picker.
  const VENUE_CELLS = [
    'YMHC MN Common Room', 'YMHC\nMN Common Room',
    'YMHC D3 Classroom', 'YMHC\nD3 Classroom',
    'YMHC E4 Classroom', 'YMHC\nE4 Classroom',
    'YMHC E4 classroom', // lowercase variant the admin also typed
  ]

  it('isYmhcVenue detects any venue wording, not a fixed list', () => {
    for (const cell of VENUE_CELLS) expect(isYmhcVenue(cell), cell).toBe(true)
    expect(isYmhcVenue('YMHC')).toBe(false)      // bare code is the course itself
    expect(isYmhcVenue('  YMHC  ')).toBe(false)  // padding is not a venue
    expect(isYmhcVenue('GT-A')).toBe(false)
  })
  it('extracts the venue half as the room', () => {
    expect(ymhcVenue('YMHC\nMN Common Room')).toBe('MN Common Room')
    expect(ymhcVenue('YMHC D3 Classroom')).toBe('D3 Classroom')
    expect(ymhcVenue('YMHC E4 classroom')).toBe('E4 classroom')
  })
  it('routes every venue wording to YMHC details and HLAM', () => {
    for (const cell of VENUE_CELLS) {
      expect(getDetailAbbr(cell), cell).toBe('YMHC')  // enrich from Sheet-2 YMHC
      expect(getArea(cell), cell).toBe('HLAM')
    }
    expect(getArea('YMHC')).toBe('HLAM')               // plain YMHC already HLAM
  })
  it('collapses every venue wording onto the already-picked code, venue as the room', () => {
    const codes = new Set<string>()
    for (const cell of VENUE_CELLS) {
      const data = buildSheet([['Tuesday, 9 June, 2026', '09.15-10.30', cell, '', '', '']])
      const parsed = parseSheetRows(data.sheet1)[0]
      // Pinned to the original wording → existing picks keep resolving, no re-pick needed.
      expect(parsed.course_code, cell).toBe(YMHC_CODE)
      expect(parsed.course_name, cell).toBe('YMHC MN Common Room') // clean display fallback
      expect(parsed.room, cell).toBe(cleanCode(cell).replace(/^YMHC\s*/i, ''))
      codes.add(parsed.course_code)
    }
    expect(codes.size).toBe(1) // ← the bug: this used to be 7 distinct courses
  })
})

describe('AREA_MAP sanity', () => {
  it('covers the headline electives', () => {
    expect(AREA_MAP['BG']).toBe('ECO')
    expect(AREA_MAP['CSGP']).toBe('SM')
    expect(AREA_MAP['PPBM']).toBe('MM')
    expect(AREA_MAP['RAI']).toBe('IS')
  })
})
