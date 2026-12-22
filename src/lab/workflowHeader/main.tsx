// Design lab only (#640): a dev page, never part of the app's build (Vite builds index.html alone).
import * as React from 'react';
import ReactDOM from 'react-dom/client';
import '../../index.css';
import { Lab } from './Lab';

const root = document.getElementById('root');
if (root)
    ReactDOM.createRoot(root).render(
        <React.StrictMode>
            <Lab />
        </React.StrictMode>
    );
