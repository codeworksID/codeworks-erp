/**
 * Renderer entry — mounts the React tree into #root and wires the
 * locale provider. The heavy lifting (IntlProvider, persisted choice,
 * default 'id' on first launch) lives in LocaleProvider.
 */
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import '@fontsource-variable/jetbrains-mono'
import '@fontsource-variable/plus-jakarta-sans'
import './index.css'
import { installTauriApi } from './tauri-api'

const rootElement = document.getElementById('root')
if (!rootElement) throw new Error('Root element #root not found in index.html')

installTauriApi()

// The chosen theme, before the first paint: the loading and sign-in screens
// come before AppShell, which owns the switch.
try {
  if (localStorage.getItem('erp.theme') === 'dark') document.documentElement.classList.add('dark')
} catch {
  // No storage: start in the light theme.
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
