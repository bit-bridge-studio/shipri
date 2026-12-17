import React from 'react';
import ReactDOM from 'react-dom/client';
import { initPrivacyAnalytics } from './analytics/privacy-analytics.js';
import RoomBoardApp from './ui/RoomBoardApp.jsx';
import './index.css';

const analytics = initPrivacyAnalytics({ env: import.meta.env });

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <RoomBoardApp analytics={analytics} />
  </React.StrictMode>
);
