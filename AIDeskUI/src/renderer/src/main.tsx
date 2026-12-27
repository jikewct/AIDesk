import { createRoot } from 'react-dom/client'
import { App } from './App'
import '../../shared/styles/scrollbar-sleek.css'
import './assets/titlebar.css'
import './assets/main.css'
createRoot(document.getElementById('root')!).render(<App />)
