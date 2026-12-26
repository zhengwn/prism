/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: Object.fromEntries(
        ['paper', 'sidebar', 'ink', 'body', 'muted', 'line', 'accent', 'selected', 'ready', 'warning']
          .map(name => [name, 'var(--' + name + ')']),
      ),
    },
  },
};
