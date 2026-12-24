#!/bin/bash
# Makes a throwaway certificate authority and a certificate for one test host.
# Usage: make-cert.sh <host> <output-directory>
set -euo pipefail
host="$1"; out="$2"; mkdir -p "$out"
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=T3 Connect simulator test CA" \
  -keyout "$out/ca.key" -out "$out/ca.pem" -addext "basicConstraints=critical,CA:TRUE" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=$host" -keyout "$out/server.key" -out "$out/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$host" > "$out/ext.cnf"
openssl x509 -req -in "$out/server.csr" -CA "$out/ca.pem" -CAkey "$out/ca.key" -CAcreateserial \
  -days 30 -extfile "$out/ext.cnf" -out "$out/server.pem" 2>/dev/null
