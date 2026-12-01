import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

const ORANGE = {
  50: '#fff4ed',
  100: '#ffe6d5',
  200: '#ffc9a9',
  300: '#ffa372',
  400: '#ff7a3d',
  500: '#ff540c', // Cloudera Orange
  600: '#f03c00',
  700: '#c72c02',
  800: '#9e250b',
  900: '#7f220c',
  950: '#450d04',
}

// Secondary accent: a clear blue, so nothing in the console reads as purple.
const BLUE = {
  50: '#eff6ff',
  100: '#dbeafe',
  200: '#bfdbfe',
  300: '#93c5fd',
  400: '#60a5fa',
  500: '#3b82f6',
  600: '#2563eb',
  700: '#1d4ed8',
  800: '#1e40af',
  900: '#1e3a8a',
  950: '#172554',
}

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    // Absolute, resolved from this file. Relative globs are resolved against
    // the process CWD, so running vite from the repo root silently matched
    // nothing and Tailwind emitted a stylesheet with no utilities in it.
    join(__dirname, 'index.html'),
    join(__dirname, 'src/**/*.{js,ts,jsx,tsx}'),
  ],
  theme: {
    extend: {
      colors: {
        // The Cloudera look: white surfaces, near-black text, neutral greys,
        // Cloudera Orange #FF540C as the accent. `primary` aliases the brand so
        // existing primary-* classes pick it up; `secondary` is a blue.
        brand: ORANGE,
        primary: ORANGE,
        secondary: BLUE,
        // Neutral greys with no tint: 50 is the page, white the cards, 900 the
        // text.
        slate: {
          50: '#f7f7f8',
          100: '#f0f0f2',
          200: '#e4e4e7',
          300: '#d1d1d6',
          400: '#a1a1aa',
          500: '#71717a',
          600: '#52525b',
          700: '#3f3f46',
          800: '#27272a',
          900: '#18181b',
          950: '#0d0d0f',
        },
        success: {
          50: '#f0fdf4',
          100: '#dcfce7',
          200: '#bbf7d0',
          300: '#86efac',
          400: '#4ade80',
          500: '#22c55e',
          600: '#16a34a',
          700: '#15803d',
          800: '#166534',
          900: '#14532d',
          950: '#052e16',
        },
        danger: {
          50: '#fef2f2',
          100: '#fee2e2',
          200: '#fecaca',
          300: '#fca5a5',
          400: '#f87171',
          500: '#ef4444',
          600: '#dc2626',
          700: '#b91c1c',
          800: '#991b1b',
          900: '#7f1d1d',
          950: '#450a0a',
        }
      },
      fontFamily: {
        // Cloudera's typeface, bundled via @fontsource-variable (imported in
        // main.jsx) so it works on Cloudera AI workspaces without internet.
        sans: ['"Plus Jakarta Sans Variable"', '"Plus Jakarta Sans"', 'Helvetica', 'Arial', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: {
        'glass': '0 8px 24px 0 rgba(0, 0, 0, 0.08)',
        'glass-inset': 'inset 0 0 0 1px rgba(0, 0, 0, 0.06)',
      },
      backdropBlur: {
        xs: '2px',
      },
      animation: {
        'fade-in': 'fadeIn 0.5s ease-in-out',
        'slide-up': 'slideUp 0.3s ease-out',
        'pulse-slow': 'pulse 3s ease-in-out infinite',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { transform: 'translateY(20px)', opacity: '0' },
          '100%': { transform: 'translateY(0)', opacity: '1' },
        }
      }
    },
  },
  plugins: [],
}