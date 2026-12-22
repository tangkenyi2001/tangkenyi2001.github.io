import React from 'react';
import { Html, useProgress } from '@react-three/drei';

// A small corner badge, so it does not cover the still behind it
export default function Loader() {
  const { progress } = useProgress();
  return (
    <Html fullscreen style={{ pointerEvents: 'none' }}>
      <p
        style={{
          position: 'absolute', right: 12, bottom: 10, margin: 0, padding: '2px 8px', borderRadius: 4,
          background: 'rgba(0, 0, 0, 0.6)', color: '#fff', fontSize: 12,
        }}
      >
        loading {Math.round(progress)}%
      </p>
    </Html>
  );
}
