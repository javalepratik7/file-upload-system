# ClamAV with our clamd.conf baked in (Docker Desktop may not be able to
# bind-mount files from your home folder, so we copy it into the image).
FROM clamav/clamav:stable
COPY clamd.conf /etc/clamav/clamd.conf
