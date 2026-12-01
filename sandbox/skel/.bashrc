# ~/.bashrc for Penguin in Terminal sandboxes
[ -z "$PS1" ] && return
HISTSIZE=5000
HISTFILESIZE=10000
shopt -s histappend checkwinsize
[ -f /usr/share/bash-completion/bash_completion ] && . /usr/share/bash-completion/bash_completion

__pit_git_branch() { git rev-parse --abbrev-ref HEAD 2>/dev/null | sed 's/.*/ (&)/'; }
PS1='\[\e[1;32m\]\u@penguin\[\e[0m\]:\[\e[1;34m\]\w\[\e[33m\]$(__pit_git_branch)\[\e[0m\]\$ '

alias ls='ls --color=auto'
alias ll='ls -alF'
alias grep='grep --color=auto'
export EDITOR=nano
export GIT_PAGER=cat
