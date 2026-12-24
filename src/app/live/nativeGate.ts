export function nativeAvailable() {
  return (
    location.hostname === "127.0.0.1" &&
    ["http:", "https:"].includes(location.protocol) &&
    !!document.head.querySelector('meta[name="audiolens-native"][content="1"]')
  );
}
