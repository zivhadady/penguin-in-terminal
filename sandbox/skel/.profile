[ -f ~/.bashrc ] && . ~/.bashrc
if [ -z "$PIT_WELCOMED" ]; then
  export PIT_WELCOMED=1
  printf '\n\e[1;36m  Welcome to your Penguin in Terminal sandbox\e[0m\n'
  printf '  This is a real Linux shell, isolated just for you. Nothing you do here can break anything.\n'
  printf '  No internet access. Files live in \e[1m~\e[0m and disappear when the sandbox resets.\n\n'
fi
