import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import {AppShell} from '../src/components/shell/AppShell';
import './globals.css';
export const metadata: Metadata = {
  title: {default:'Cardalog',template:'%s | Cardalog'},
  description: 'One place for your trading card catalogue, collection and marketplace.',
  robots: { index: false, follow: false },
};
export default function RootLayout({children}:Readonly<{children:ReactNode}>){
  return <html lang="en"><body><AppShell>{children}</AppShell></body></html>;
}
