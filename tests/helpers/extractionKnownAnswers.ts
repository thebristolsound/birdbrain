import { resolve } from 'path'
import type { ExtractedDatum } from '@main/services/dataExtractor'

// The rows the extraction pipeline produced for each fixture on the main
// process, before extraction moved into the utility process (#598): computed
// with extractData(extractHtmlFromMhtml(fixture)) at commit 3d9ef9a9. The page of
// unusual hosts came later (#2459): the hosts whose rows the ioc-extractor and tldts
// updates of #2455 could change, pinned at 1a1ad529 with the wrong rows as they are.
export const FIXTURE_KNOWN_ANSWERS: Record<string, string[]> = {
  'cnn-pope-synthetic.mhtml': [
    'Infrastructure|Domain Reference|cnn.com',
    'Infrastructure|Domain Reference|www.cnn.com',
    'Infrastructure|Email Address|newsroom@cnn.com',
    'Infrastructure|IPv4 Address|8.8.8.8',
    'Infrastructure|MD5 Hash|d41d8cd98f00b204e9800998ecf8427e',
    'Vulnerability|CVE|CVE-2024-1234'
  ],
  'cnn-iran-synthetic.mhtml': [
    'Infrastructure|Domain Reference|cnn.com',
    'Infrastructure|Domain Reference|www.cnn.com',
    'Infrastructure|Email Address|cyberdesk@cnn.com',
    'Infrastructure|IPv4 Address|1.1.1.1'
  ],
  // The page also names 'me.bw', '127.1' and '0x7f.1', in its text and in links. They give no
  // row: tldts 7.6.10 lists 'me.bw' as a public suffix, where 7.4.19 read it as a domain under
  // 'bw', and the other two are short forms of a loopback address.
  'unusual-hosts-synthetic.mhtml': [
    'Infrastructure|Domain Reference|bxn--heron.example.net',
    'Infrastructure|Domain Reference|depot.example.net',
    // Wrong: the page holds only the link to 'bxn--heron.example.net', whose own row is above.
    'Infrastructure|Domain Reference|heron.example.net',
    // Wrong: the text holds 'axn--quill.example.net', and no row gives that host.
    'Infrastructure|Domain Reference|quill.example.net',
    // Wrong: the page holds this after one more label, 'q' 63 times. The whole host is 267
    // characters, too long for a row, and the scan matched from its second label.
    `Infrastructure|Domain Reference|${['r', 's', 't'].map((letter) => letter.repeat(63)).join('.')}.example.net`
  ]
}

export const FIXTURE_DIR = resolve(__dirname, '../main/services/extraction/fixtures')

export function rowKeys(
  rows: Pick<ExtractedDatum, 'category' | 'subcategory' | 'value'>[]
): string[] {
  return rows
    .map(({ category, subcategory, value }) => `${category}|${subcategory}|${value}`)
    .sort()
}
