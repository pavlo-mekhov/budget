import { Platform, Share } from 'react-native';

/**
 * Hands a CSV to the user: on the web a CSV file download (a Blob through a link, as a browser saves
 * it), elsewhere the share sheet with the CSV as text, as React Native's Share has no file to attach.
 * A byte-order mark first, so Excel reads the file as UTF-8 (names with accents, curly quotes).
 */
export async function saveCsv(fileName: string, csv: string) {
  if (Platform.OS === 'web') {
    const url = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The download has the data by now; a later revoke only frees it.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return;
  }
  await Share.share({ message: csv, title: fileName });
}
