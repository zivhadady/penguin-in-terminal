#!/bin/sh
# Start the simulation agent next to the kwok all-in-one cluster.
/etc/pit/agent.sh &
exec /entrypoint.sh "$@"
