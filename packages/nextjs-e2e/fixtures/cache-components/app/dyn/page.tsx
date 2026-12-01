import { connection } from 'next/server';
import { Suspense } from 'react';

async function D() {
  await connection();
  return <p>{new Date().toISOString()}</p>;
}
export default function P() {
  return (
    <Suspense fallback="x">
      <D />
    </Suspense>
  );
}
