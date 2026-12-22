import React, { Suspense } from 'react';
import { Canvas } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import MBSScene from './MbsScene';
import Loader from './Loader';

export default function Scene() {
  // Detect if on mobile (client-side only)
  const [isMobile, setIsMobile] = React.useState(false);
  const [webglSupported, setWebglSupported] = React.useState(true);

  React.useEffect(() => {
    const checkMobile = () => setIsMobile(window.innerWidth < 768);
    checkMobile();
    window.addEventListener('resize', checkMobile);
    // WebGL support check
    function isWebGLAvailable() {
      try {
        const canvas = document.createElement('canvas');
        return !!(
          window.WebGLRenderingContext &&
          (canvas.getContext('webgl') || canvas.getContext('experimental-webgl'))
        );
      } catch {
        return false;
      }
    }
    const supported = isWebGLAvailable();
    setWebglSupported(supported);
    // Without WebGL nothing will draw, so uncover the message below
    if (!supported) document.querySelector('.scene')?.setAttribute('data-ready', '');
    return () => window.removeEventListener('resize', checkMobile);
  }, []);

  // Camera props with explicit tuple typing
  const cameraProps = isMobile
    ? { position: [0, 0, 28], fov: 70 }
    : { position: [0, 0, 20], fov: 60 };

  if (!webglSupported) {
  return (
    <div style={{ 
      height: '100%', 
      width: '100%', 
      overflow: 'hidden',
      position: 'relative'
    }}>
      <img 
        src="/img/threejs-fallback.png" 
        alt="3D Scene Preview" 
        style={{ 
          width: '100%', 
          height: '100%', 
          objectFit: 'cover'
        }} 
      />
      <div style={{
        position: 'absolute',
        bottom: 20,
        left: 20,
        right: 20,
        background: 'rgba(0, 0, 0, 0.8)',
        padding: '16px',
        borderRadius: 8,
        color: '#fff',
        textAlign: 'center'
      }}>
        <p style={{ margin: 0, fontSize: '14px' }}>
          Enable WebGL to view the interactive 3D animation
        </p>
      </div>
    </div>
  );
}

  return (
    <div style={{ height: '100%', width: '100%' }}>
      <Canvas
        gl={{
          outputColorSpace: THREE.SRGBColorSpace,
          toneMapping: THREE.ACESFilmicToneMapping,
        }}
        camera={cameraProps}
      >
        <OrbitControls maxPolarAngle={Math.PI / 2} minDistance={8} maxDistance={32} />
        <Suspense fallback={<Loader />}>
          <MBSScene />
        </Suspense>
      </Canvas>
    </div>
  );
}
